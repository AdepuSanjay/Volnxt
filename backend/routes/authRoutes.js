const express = require('express');
const router = express.Router();
const { registerUser, authUser, getMe, forgotPassword, resetPassword } = require('../controllers/authController');
const { protect } = require('../middlewares/authMiddleware');
const upload = require('../middlewares/uploadMiddleware');

const handleProfilePhotoUpload = (req, res, next) => {
	if (!req.is('multipart/form-data')) {
		return next();
	}
	upload.single('profilePhoto')(req, res, (err) => {
		if (err) {
			return res.status(400).json({ message: err.message || 'Profile photo upload failed' });
		}
		next();
	});
};

router.post('/register', (req, res, next) => {
	req.registrationRole = 'RIDER';
	next();
}, handleProfilePhotoUpload, registerUser);
router.post('/login', authUser);
router.get('/me', protect, getMe);
router.post('/forgot-password', forgotPassword);
router.post('/reset-password', resetPassword);

module.exports = router;
