// URL de l'API : le Worker Cloudflare quand la PWA est servie par GitHub Pages,
// sinon la même origine (serveur Node local).
export const API_BASE = location.hostname.endsWith('github.io') ? 'https://heater-app.marseille-tech.workers.dev' : '';
