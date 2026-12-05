# Radiateurs — PWA Cozytouch

Pilotage des radiateurs Thermor / Atlantic reliés à un bridge Cozytouch : température, consigne, mode (manuel, programme, auto, arrêt) et allure (confort, éco, hors-gel, arrêt).

Le bridge n'a pas d'API locale et le cloud Overkiz refuse les appels directs depuis un navigateur. Un relais garde donc les identifiants Cozytouch, ouvre la session et ne transmet que les commandes déclarées par chaque radiateur. Chaque utilisateur s'y connecte avec son propre code.

```
Téléphone (PWA, GitHub Pages) ──code perso──▶ Worker Cloudflare ──session──▶ Cloud Cozytouch ──▶ bridge ──▶ radiateurs
```

## Mise en ligne (GitHub Pages + Cloudflare Worker)

- PWA : `https://milardv.github.io/heater-app/`, publiée par GitHub Actions à chaque push sur `main` (`.github/workflows/deploy.yml`).
- Worker : `https://heater-app.marseille-tech.workers.dev`, déployé depuis un poste connecté à Cloudflare (`npx wrangler login` une fois) :
  ```
  npm run worker:deploy
  ```
  Pour le déployer aussi depuis GitHub Actions, ajouter les secrets de dépôt `CLOUDFLARE_API_TOKEN` (modèle « Edit Cloudflare Workers ») et `CLOUDFLARE_ACCOUNT_ID`.

Secrets du Worker (une fois, conservés entre les déploiements) :

```
npx wrangler secret put COZYTOUCH_USERNAME
npx wrangler secret put COZYTOUCH_PASSWORD
npx wrangler secret put APP_TOKENS        # vmilard:<code>,jehanne:<code> (codes : openssl rand -hex 16)
```

Côté GitHub : dépôt public et *Settings → Pages → Source* : **GitHub Actions**.

Sur chaque téléphone : ouvrir la PWA dans Chrome → ⋮ → *Installer l'application* (Safari : Partager → *Sur l'écran d'accueil*), puis saisir son code.

## Sécurité

- **Codes personnels** : 128 bits aléatoires, un par personne, comparés à temps constant. Chaque commande est journalisée avec le nom (`[exec] jehanne ...`, visible dans *Workers → heater-app → Logs*). Pour couper un accès : remettre le secret `APP_TOKENS` sans ce code.
- **Identifiants Cozytouch** : uniquement dans les secrets du Worker Cloudflare, jamais sur les téléphones ni dans le dépôt.
- **Relais restreint** : seules les commandes déclarées par un radiateur passent ; CORS limité à `https://milardv.github.io` (`ALLOWED_ORIGINS` dans `wrangler.toml`).
- **Session** : un Durable Object unique garde le cookie Overkiz ; après un échec de connexion, 60 s d'attente avant de réessayer (Overkiz bloque les connexions répétées).

## En local

Node 20.12 ou plus.

- `npm run mock` : serveur Node avec de faux radiateurs, sur `http://127.0.0.1:8787` (codes dans `.env`, voir `.env.example`).
- `npm start` : même chose sur le vrai compte (`COZYTOUCH_USERNAME` / `COZYTOUCH_PASSWORD` dans `.env`).
- `npm run worker:dev` : le Worker en local ; variables dans `.dev.vars` (ex. `MOCK=1`, `APP_TOKENS=...`, `ALLOWED_ORIGINS=http://localhost:8791`).

Le serveur Node n'écoute que sur `127.0.0.1`. Pour s'en servir sans Cloudflare, le publier sur son réseau Tailscale avec `sudo tailscale serve --bg 8787`.

## Notes

- Le menu ⋯ d'une carte affiche tous les états bruts et les commandes du radiateur : utile si un modèle se comporte différemment.
- Le radiateur met quelques secondes à confirmer un changement ; la PWA relit l'état 5 s puis 20 s après chaque commande.
