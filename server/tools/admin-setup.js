// Makes a new secret for the admin page's one-time codes.
// Run: npm run admin-setup
// Then:
//  1. In your authenticator app (Microsoft Authenticator, Google
//     Authenticator, ...), add an account and choose "enter a setup key".
//     Type the key below (time-based).
//  2. On Render, add ADMIN_TOTP_SECRET with the same key, and ADMIN_PASSWORD
//     with a long password of your own. Then deploy.
// Keep the key private: anyone with it and the admin password can sign in.

import { newTotpSecret } from '../src/totp.js';

const secret = newTotpSecret();
console.log('\nSetup key for your authenticator app (and ADMIN_TOTP_SECRET on Render):\n');
console.log(`  ${secret.match(/.{1,4}/g).join(' ')}\n`);
console.log('Account name: Classroom Hub admin. Type: time-based. Spaces don\'t matter.\n');
