# Gem Star Audio - iPhone app

The website (gemstaraudio.com) inside a native app, with native recording, Apple
subscriptions, Restore Purchases, account deletion and the iPhone share menu.

## Before it can work
The web changes on this branch must be live on gemstaraudio.com (merge to the production branch),
because the app loads the live site.

## One-time setup
1. Apple Developer Program: enroll as Gem Star Audio LLC, then accept the Paid Apps agreement
   (banking and tax) in App Store Connect. Apply for the Small Business Program (15%).
2. App Store Connect: create the app with bundle ID com.gemstaraudio.app.
3. Subscriptions (one group, monthly): gemstar_starter, gemstar_mix, gemstar_unlimited.
4. Users and Access > Integrations > In-App Purchase: create a key. Add to Vercel:
   APPLE_IAP_ISSUER_ID, APPLE_IAP_KEY_ID, APPLE_IAP_PRIVATE_KEY (contents of the .p8 file).
   Never commit the key to GitHub.

## Build on the Mac (Xcode 26+, Node 22+)
    cd ios-app
    npm install
    npx cap sync ios
    npx cap open ios
In Xcode: App target > Signing & Capabilities: pick the Gem Star Audio team, add the
"In-App Purchase" capability. Plug in the iPhone and press Run. Then Product > Archive >
Distribute > App Store Connect, and test through TestFlight.

## Test on a real iPhone before submitting
- Record over a beat with wired headphones, AirPods and the Scarlett: does the vocal land on time?
- Buy each plan (TestFlight purchases are free), sign in with the emailed code, Restore Purchases.
- Export a mix: the share menu opens. Import a beat from Files.
- Delete account with a throwaway account.
- Airplane mode at launch shows the offline screen.

## Store listing
- Do not mention Auto-Tune, Android, Google Play or voice commands (not available on iPhone).
- Privacy answers: email address and audio data, linked to the user, used for app functionality,
  no tracking. Privacy URL: https://gemstaraudio.com/privacy.html
- Review notes: give the review login and say subscriptions are on the pricing section.
