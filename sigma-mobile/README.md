# Sigma Mobile Assistant (Standalone PWA)

100% independent from your Windows PC — works over 5G, mobile data, any Wi-Fi, or offline once installed. No same network or running PC server needed.

## Host for Free in 30 Seconds (Any Internet / Mobile Data)

Mobile browsers require an `https://` URL for microphone access and Home Screen installation:

1. **Vercel (recommended, uses your browser login)**:
   - Double-click **`deploy-vercel.bat`** in `S:\project\sigma-mobile` (runs `npx.cmd vercel --prod`).
   - Sign in when prompted, press Enter to accept defaults, and open the `https://...vercel.app` Production URL on your phone!
2. **Or GitHub Pages / Cloudflare Pages**:
   - Push `S:\project\sigma-mobile` to a GitHub repo and enable **GitHub Pages** (or **Cloudflare Pages**).

*(Note: Netlify Drop currently rate-limits/team-locks dropped sites with HTTP 429; Vercel or GitHub Pages gives an immediately public HTTPS URL.)*

## Install as an App on Your Phone

1. Open your deployed `https://...` URL in **Chrome** on Android.
2. Tap **`INSTALL`** in Sigma's top bar (or Chrome menu `⋮` -> **Add to Home screen** / **Install app**).
3. Tap **`SETUP`** inside Sigma Mobile to paste your Gemini API key (stored privately in your phone's `localStorage`, never on any server).
4. Tap **`SYNC`** to import contacts from Android's Google Contacts Picker or a Google CSV / `.vcf` file.
