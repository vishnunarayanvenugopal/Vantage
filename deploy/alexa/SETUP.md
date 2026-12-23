# Vantage Alexa Voice Skill — Zero-Friction User & Owner Guide

## How Regular Users Connect Their Echo (10 Seconds, Zero Setup)
Once you enable the **Vantage** skill (via Beta Invite Link or Alexa Skills Store), **users never touch a developer console or type passwords**:
1. Open **Vantage → Profile settings → Alexa voice assistant**.
2. Tap **Connect Alexa (6-digit code)** — a big 6-digit code appears (e.g. `4 8 2 9 1 0`).
3. Speak to any Echo device:
   - *"Alexa, open Vantage"*
   - *"Link 4 8 2 9 1 0"*
4. Done! Their Echo is permanently linked to their isolated Vantage workspace.

### Example Things Users Can Say Anytime
- *"Alexa, open Vantage"* → enters live back-and-forth AI mode!
- *"I had 2 chapatis and 150 grams chicken"*
- *"I did bench press 65 kilos trained until burn"*
- *"My weight is 84.4"*
- *"How much protein do I have left today?"*
- *"How can I improve my progress this week?"*
- *"Undo that"* / *"Yes"* / *"Stop"*

---

## One-Time Owner Setup (3 Minutes in Amazon Alexa Console)
You only do this **once** for the entire Vantage platform:

1. Go to **https://developer.amazon.com/alexa/console/ask** (sign in with your Amazon account).
2. Click **Create Skill**:
   - **Skill name:** `Vantage`
   - **Primary locale:** `English (IN)` (you can also add `English (US)` under Language Settings using the exact same JSON!)
   - **Experience / Model:** `Other` → `Custom`
   - **Hosting:** `Provision your own`
3. In the left sidebar, click **Interaction Model → JSON Editor**:
   - Paste the contents of [`deploy/alexa/interaction-model.json`](./interaction-model.json) and click **Save Model** → **Build Model**.
4. In the left sidebar, click **Endpoint**:
   - Select **HTTPS**.
   - **Default Region URL:** `https://vantage.example.com/api/v1/alexa/webhook`
   - **SSL Certificate Type:** Select *"My development endpoint has a certificate from a trusted certificate authority"* (Caddy provides trusted Let's Encrypt TLS!).
   - Click **Save Endpoints**.
5. *(Optional Security Lock)* Copy your **Skill ID** (`amzn1.ask.skill....`) from the console and add `VANTAGE_ALEXA_SKILL_ID=amzn1.ask.skill....` to `/etc/vantage/vantage.env` on your Vantage VM.
6. **Share with Family in 1 Click (No Store Review Needed):**
   - Go to the **Distribution → Availability → Beta Test** tab in the Alexa console.
   - Add household member Amazon emails (e.g., `member1@example.com`, `member2@example.com`) and copy the **Beta Test Invite URL**.
   - They tap that 1 link on their phone → tap **Enable** → speak their 6-digit Vantage code!
