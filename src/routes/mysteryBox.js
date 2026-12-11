// Theme-facing routes under /mystery-box: the prize claim (send-otp, verify)
// and record-loss for the next-order reward. The Shopify webhook is mounted
// separately in app.js because it needs the raw body.
import { Router } from 'express';
import { sendOtp } from '../controllers/sendOtp.js';
import { verifyAndClaim } from '../controllers/verifyAndClaim.js';
import { recordLoss } from '../controllers/recordLoss.js';

const router = Router();

router.post('/send-otp', sendOtp);
router.post('/verify-otp-and-claim', verifyAndClaim);
router.post('/record-loss', recordLoss);

export default router;
