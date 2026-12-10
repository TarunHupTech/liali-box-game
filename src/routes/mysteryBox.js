import { Router } from 'express';
import { sendOtp } from '../controllers/sendOtp.js';
import { verifyAndClaim } from '../controllers/verifyAndClaim.js';

const router = Router();

router.post('/send-otp', sendOtp);
router.post('/verify-otp-and-claim', verifyAndClaim);

export default router;
