# IT Repair Dispatch (`SRS-ITR-001`)

Full-stack IT repair intake, deterministic rule-based technician matching, and dispatch management platform.

## Tech Stack
- **Frontend:** React 19, TypeScript, Vite 8, Tailwind CSS v4, Recharts, Lucide React
- **Backend:** Express 4 (`server.ts`), Zod, `tsx`
- **Matching & Worker:** Deterministic rule engine (`server/matching.ts`) + serialized assignment worker (`server/worker.ts`)

## Local Development

**Prerequisites:** Node.js 22+

1. Install dependencies:
   ```bash
   npm install
   ```
2. Create `.env` from `.env.example` (optional for local preview):
   ```bash
   cp .env.example .env
   ```
   Set `ADMIN_PASSCODE` in `.env` if you want a fixed admin passcode; otherwise, use the first-run Admin setup form in the UI.
3. Run the development server (API + Vite middleware on port 3000):
   ```bash
   npm run dev
   ```
4. Verify TypeScript, production build, and unit tests:
   ```bash
   npm run lint
   npm run build
   npm test
   ```

## Deployment (Railway Backend + Vercel Frontend)
1. **Railway (Backend):**
   - Uses `railway.json` (`npm start`, `/api/v1/health`, `numReplicas: 1`).
   - Set `NODE_ENV=production` and `ADMIN_PASSCODE` in Railway Variables.
2. **Vercel (Frontend):**
   - Update `vercel.json` with your Railway public domain in `/api/(.*)` rewrite destination.
   - Framework Preset: `Vite`, Build Command: `npm run build`, Output Directory: `dist`.
