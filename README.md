# Radiateurs — PWA Cozytouch

Pilotage des radiateurs Thermor / Atlantic reliés à un bridge Cozytouch : température, consigne, mode (manuel, programme, auto, arrêt) et allure (confort, éco, hors-gel, arrêt).

Le bridge n'a pas d'API locale et le cloud Overkiz refuse les appels directs depuis un navigateur. Un relais garde donc les identifiants Cozytouch, ouvre la session et ne transmet que les commandes déclarées par chaque radiateur. Chaque utilisateur s'y connecte avec son propre code.

```
Téléphone (PWA, GitHub Pages) ──code perso──▶ Worker Cloudflare ──session──▶ Cloud Cozytouch ──▶ bridge ──▶ radiateurs
```

## Mise en ligne (GitHub Pages + Cloudflare Worker)

Tout est gratuit, aucun PC n'a besoin de rester allumé. Chaque push sur `main` redéploie le Worker puis la PWA (`.github/workflows/deploy.yml`).

1. **GitHub** (dépôt `heater-app`) :
   - *Settings → General → Danger Zone → Change visibility* → Public (obligatoire pour Pages gratuit ; aucun secret n'est dans le code).
   - *Settings → Pages → Build and deployment → Source* : **GitHub Actions**.
2. **Cloudflare** : créer un compte gratuit, ouvrir *Workers & Pages* une fois (choix du sous-domaine `xxx.workers.dev`), puis :
   - *My Profile → API Tokens → Create Token* → modèle **Edit Cloudflare Workers**.
   - Noter l'*Account ID* (colonne de droite de *Workers & Pages*).
3. **Secrets GitHub** (*Settings → Secrets and variables → Actions → New repository secret*) :

   | Secret | Valeur |
   |---|---|
   | `CLOUDFLARE_API_TOKEN` | le token créé ci-dessus |
   | `CLOUDFLARE_ACCOUNT_ID` | l'Account ID |
   | `COZYTOUCH_USERNAME` | e-mail du compte Cozytouch |
   | `COZYTOUCH_PASSWORD` | mot de passe Cozytouch |
   | `APP_TOKENS` | `vmilard:<code>,jehanne:<code>` (codes : `openssl rand -hex 16`) |

4. *Actions → Déploiement → Run workflow*.
5. Sur chaque téléphone : ouvrir `https://milardv.github.io/heater-app/` dans Chrome → ⋮ → *Installer l'application* (Safari : Partager → *Sur l'écran d'accueil*), puis saisir son code.

## Sécurité

- **Codes personnels** : 128 bits aléatoires, un par personne, comparés à temps constant. Chaque commande est journalisée avec le nom (`[exec] jehanne ...`, visible dans *Workers → heater-app → Logs*). Pour couper un accès : retirer le code du secret `APP_TOKENS` et relancer le déploiement.
- **Identifiants Cozytouch** : uniquement dans les secrets GitHub / Cloudflare, jamais sur les téléphones ni dans le dépôt.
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
