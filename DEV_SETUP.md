# Development Environment Setup

Assumes Windows 10/11 (tell me if it is macOS or Linux, Q2). Use a computer with 8 GB RAM at minimum, 16 GB preferred. This can be the shop laptop, but develop and run the shop with separate browser profiles and separate Supabase projects.

## 1. Install
1. **Git**: https://git-scm.com
2. **Node.js 24 LTS**: https://nodejs.org (choose version 24), then `npm install -g npm@11.21.3`
3. **WSL 2**: in an administrator PowerShell run `wsl --install`, then restart
4. **Docker Desktop**: https://www.docker.com/products/docker-desktop (check that your business qualifies for free use)
5. **VS Code**, and **Chrome** or **Edge**

## 2. Accounts
- GitHub: one **private** repository, `smart-shop-os`.
- Supabase: a development project in the Mumbai region. Create production later.
- Hosting: needed from the pilot. Vercel's free tier is for non-commercial use, so plan on a paid tier or another host.

## 3. Check
```powershell
git --version
node -v                 # v24.x
docker run hello-world
mkdir supabase-check; cd supabase-check
npx supabase init
npx supabase start      # first run downloads several GB
npx supabase stop
```
If all succeed, the machine is ready. Delete `supabase-check`.

Optional check of the pinned dependency set: copy `docs/dependencies/` to a temporary folder and run `npm ci --strict-peer-deps` there.

## 4. Secrets
Phase 1 provides `.env.example`. You will copy it to `.env.local` with:
```
NEXT_PUBLIC_SUPABASE_URL=
NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY=
SUPABASE_SECRET_KEY=      # server only
```
Never commit it or paste the secret key into chat.

## 5. Shop laptop (before the pilot)
Disk encryption on (Windows Home offers "device encryption" only on some hardware; otherwise BitLocker needs Pro), separate password-protected account, automatic time sync, UPS or healthy battery, and no "clear browsing data on exit".
