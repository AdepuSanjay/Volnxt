const express = require('express');
const { createOrder, verifyPayment, markPaymentCompletedByProvider } = require('../controllers/paymentController');
const { protect, rider, provider } = require('../middlewares/authMiddleware');

const router = express.Router();

router.post('/order', protect, rider, createOrder);
router.post('/verify', protect, rider, verifyPayment);
router.post('/:sessionId/complete', protect, provider, markPaymentCompletedByProvider);

module.exports = router;