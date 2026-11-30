const crypto = require('crypto');
const Razorpay = require('razorpay');
const ChargingRequest = require('../models/ChargingRequest');
const ChargingSession = require('../models/ChargingSession');
const Payment = require('../models/Payment');

const RAZORPAY_KEY_ID = process.env.RAZORPAY_KEY_ID || 'rzp_test_your_key_id';
const RAZORPAY_KEY_SECRET = process.env.RAZORPAY_KEY_SECRET || 'your_razorpay_test_key_secret';
const SAMPLE_GATEWAY_SECRET = 'volnxt_sample_gateway_secret';

const isRazorpayConfigured = () => (
  Boolean(RAZORPAY_KEY_ID && RAZORPAY_KEY_SECRET)
  && !RAZORPAY_KEY_ID.includes('your_key_id')
  && !RAZORPAY_KEY_SECRET.includes('your_razorpay')
);

const getRazorpayClient = () => {
  if (!isRazorpayConfigured()) {
    const error = new Error('Razorpay is not configured');
    error.status = 503;
    throw error;
  }
  return new Razorpay({ key_id: RAZORPAY_KEY_ID, key_secret: RAZORPAY_KEY_SECRET });
};

const createOrder = async (req, res) => {
  try {
    const { sessionId } = req.body;
    if (!sessionId) return res.status(400).json({ message: 'sessionId is required' });

    const session = await ChargingSession.findById(sessionId);
    if (!session) return res.status(404).json({ message: 'Session not found' });
    if (String(session.riderId) !== String(req.user._id)) {
      return res.status(403).json({ message: 'Only the rider for this session can pay' });
    }
    if (session.status !== 'PAYMENT_PENDING' || !Number.isFinite(session.finalAmount)) {
      return res.status(409).json({ message: 'This session is not awaiting payment' });
    }

    const amountPaise = Math.round(session.finalAmount * 100);
    if (amountPaise < 100) return res.status(400).json({ message: 'Payment amount must be at least ₹1' });

    const useSampleGateway = !isRazorpayConfigured();
    let payment = await Payment.findOne({ sessionId: session._id });
    if (payment?.status === 'PAID') {
      return res.status(409).json({ message: 'This session has already been paid' });
    }

    if (payment?.status === 'PENDING' && payment.razorpayOrderId && payment.amountPaise === amountPaise) {
      const isSampleOrder = payment.razorpayOrderId.startsWith('order_sample_');
      if (isSampleOrder === useSampleGateway) {
        return res.json({
          gateway: isSampleOrder ? 'SAMPLE' : 'RAZORPAY',
          keyId: isSampleOrder ? 'sample_test_key' : RAZORPAY_KEY_ID,
          orderId: payment.razorpayOrderId,
          amount: payment.amountPaise,
          currency: payment.currency || 'INR',
          sessionId: session._id
        });
      }
    }

    const orderId = useSampleGateway
      ? `order_sample_${crypto.randomBytes(8).toString('hex')}`
      : (await getRazorpayClient().orders.create({
          amount: amountPaise,
          currency: 'INR',
          receipt: `volnxt_${session._id}`,
          notes: { sessionId: String(session._id) }
        })).id;

    if (!payment) {
      payment = new Payment({
        sessionId: session._id,
        riderId: session.riderId,
        providerId: session.providerId,
        grossAmount: session.finalAmount,
        platformFee: session.platformFee,
        providerAmount: session.providerAmount
      });
    }
    payment.razorpayOrderId = orderId;
    payment.amountPaise = amountPaise;
    payment.currency = 'INR';
    payment.status = 'PENDING';
    await payment.save();

    res.status(201).json({
      gateway: useSampleGateway ? 'SAMPLE' : 'RAZORPAY',
      keyId: useSampleGateway ? 'sample_test_key' : RAZORPAY_KEY_ID,
      orderId,
      amount: amountPaise,
      currency: 'INR',
      sessionId: session._id
    });
  } catch (error) {
    res.status(error.status || 500).json({ message: error.message || 'Unable to create payment order' });
  }
};

const verifyPayment = async (req, res) => {
  try {
    const {
      razorpay_order_id: orderId,
      razorpay_payment_id: paymentId,
      razorpay_signature: signature,
      sample_status: sampleStatus
    } = req.body;
    if (!orderId || !paymentId || !signature) {
      return res.status(400).json({ message: 'Payment details are required' });
    }

    const payment = await Payment.findOne({ razorpayOrderId: orderId });
    if (!payment) return res.status(404).json({ message: 'Payment order not found' });
    if (String(payment.riderId) !== String(req.user._id)) {
      return res.status(403).json({ message: 'Only the rider for this payment can verify it' });
    }
    if (payment.status === 'PAID') {
      if (payment.razorpayPaymentId !== paymentId) {
        return res.status(409).json({ message: 'This order was completed with another payment' });
      }
      const completedSession = await ChargingSession.findById(payment.sessionId).populate('providerId riderId');
      return res.json({ session: completedSession, payment });
    }

    const isSampleOrder = orderId.startsWith('order_sample_');
    let verifiedSignature = signature;

    if (isSampleOrder) {
      if (sampleStatus === 'FAILED') {
        payment.status = 'FAILED';
        await payment.save();
        return res.status(402).json({ message: 'Sample payment was declined. Please try again.' });
      }
      verifiedSignature = crypto.createHmac('sha256', SAMPLE_GATEWAY_SECRET).update(`${orderId}|${paymentId}`).digest('hex');
    } else {
      const expectedSignature = crypto.createHmac('sha256', RAZORPAY_KEY_SECRET).update(`${orderId}|${paymentId}`).digest('hex');
      const expectedBuffer = Buffer.from(expectedSignature, 'hex');
      const signatureBuffer = Buffer.from(signature, 'hex');
      if (expectedBuffer.length !== signatureBuffer.length || !crypto.timingSafeEqual(expectedBuffer, signatureBuffer)) {
        return res.status(400).json({ message: 'Payment signature verification failed' });
      }
    }

    const session = await ChargingSession.findById(payment.sessionId);
    if (!session || String(session.riderId) !== String(req.user._id)) {
      return res.status(404).json({ message: 'Payment session not found' });
    }
    if (!['PAYMENT_PENDING', 'COMPLETED'].includes(session.status)) {
      return res.status(409).json({ message: 'Session is not ready to be settled' });
    }

    if (!isSampleOrder) {
      const razorpay = getRazorpayClient();
      let gatewayPayment = await razorpay.payments.fetch(paymentId);
      if (gatewayPayment.order_id !== orderId
        || Number(gatewayPayment.amount) !== payment.amountPaise
        || gatewayPayment.currency !== (payment.currency || 'INR')) {
        return res.status(400).json({ message: 'Payment details do not match this order' });
      }
      if (gatewayPayment.status === 'authorized') {
        await razorpay.payments.capture(paymentId, gatewayPayment.amount, gatewayPayment.currency);
        gatewayPayment = await razorpay.payments.fetch(paymentId);
      }
      if (gatewayPayment.status !== 'captured') {
        return res.status(402).json({ message: 'Razorpay has not captured this payment yet' });
      }
    }

    session.status = 'COMPLETED';
    session.endTime = session.endTime || new Date();
    await session.save();

    const request = await ChargingRequest.findById(session.requestId);
    if (request) {
      request.status = 'COMPLETED';
      await request.save();
    }

    payment.status = 'PAID';
    payment.razorpayPaymentId = paymentId;
    payment.razorpaySignature = verifiedSignature;
    await payment.save();

    const populatedSession = await ChargingSession.findById(session._id).populate('providerId riderId');
    res.json({ session: populatedSession, payment });
  } catch (error) {
    res.status(error.status || 500).json({ message: error.message || 'Unable to verify payment' });
  }
};

const markPaymentCompletedByProvider = async (req, res) => {
  try {
    const { sessionId } = req.params;
    const session = await ChargingSession.findById(sessionId);
    if (!session) return res.status(404).json({ message: 'Session not found' });

    if (String(session.providerId) !== String(req.user._id)) {
      return res.status(403).json({ message: 'Only the assigned provider can confirm payment for this session' });
    }

    if (session.status === 'COMPLETED') {
      const existingPayment = await Payment.findOne({ sessionId: session._id });
      const populatedSession = await ChargingSession.findById(session._id).populate('providerId riderId');
      return res.json({ session: populatedSession, payment: existingPayment });
    }

    if (session.status !== 'PAYMENT_PENDING') {
      return res.status(409).json({ message: 'Session must be awaiting payment before marking payment completed' });
    }

    session.status = 'COMPLETED';
    session.endTime = session.endTime || new Date();
    await session.save();

    const request = await ChargingRequest.findById(session.requestId);
    if (request) {
      request.status = 'COMPLETED';
      await request.save();
    }

    let payment = await Payment.findOne({ sessionId: session._id });
    if (!payment) {
      payment = new Payment({
        sessionId: session._id,
        riderId: session.riderId,
        providerId: session.providerId,
        grossAmount: session.finalAmount,
        platformFee: session.platformFee,
        providerAmount: session.providerAmount,
        currency: 'INR',
        amountPaise: Math.round((session.finalAmount || 0) * 100)
      });
    }

    payment.status = 'PAID';
    payment.razorpayPaymentId = payment.razorpayPaymentId || `pay_provider_${crypto.randomBytes(6).toString('hex')}`;
    await payment.save();

    const populatedSession = await ChargingSession.findById(session._id).populate('providerId riderId');
    res.json({ session: populatedSession, payment });
  } catch (error) {
    res.status(error.status || 500).json({ message: error.message || 'Unable to mark payment as completed' });
  }
};

module.exports = { createOrder, verifyPayment, markPaymentCompletedByProvider };