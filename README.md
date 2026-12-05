# Radiateurs — PWA Cozytouch

Pilotage des radiateurs Thermor / Atlantic reliés à un bridge Cozytouch : température, consigne, mode (manuel, programme, auto, arrêt) et allure (confort, éco, hors-gel, arrêt).

Le bridge n'a pas d'API locale : tout passe par le cloud Overkiz, comme l'appli officielle. Un petit serveur Node (sans dépendance) garde les identifiants Cozytouch, ouvre la session et ne relaie que les commandes déclarées par chaque radiateur. La PWA lui parle avec un code personnel par utilisateur.

## Installation

Node 20.12 ou plus, sur une machine allumée en permanence (PC, Raspberry Pi, NAS).

1. `cp .env.example .env`, puis compléter :
   ```
   COZYTOUCH_USERNAME=adresse@mail.fr
   COZYTOUCH_PASSWORD=mot de passe de l'appli Cozytouch
   APP_TOKENS=vmilard:<code>,jehanne:<code>   # codes : openssl rand -hex 16
   ```
2. Lancer : `npm start` (ou `npm run mock` pour tester sans toucher aux radiateurs).

## Accès réservé (Tailscale)

Deux verrous :

1. **Réseau** : le serveur n'écoute que sur `127.0.0.1`, rien n'est exposé sur Internet ni sur le Wi-Fi. Seul `tailscale serve` le publie, en HTTPS, aux appareils autorisés sur Tailscale.
2. **Code personnel** : chaque personne a son code dans `APP_TOKENS`. Les commandes sont journalisées avec le nom (`[exec] jehanne ...`). Pour couper un accès, retirer la ligne et redémarrer.

Mise en place :

1. Installer Tailscale sur la machine (`curl -fsSL https://tailscale.com/install.sh | sh` puis `sudo tailscale up`) et sur ton téléphone.
2. Publier l'appli : `sudo tailscale serve --bg 8787`.
3. Donner l'accès à Jehanne : console Tailscale → *Machines* → la machine → *Share…* → son adresse mail. Jehanne installe Tailscale sur son téléphone et accepte le partage ; seule cette machine lui est visible, pas le reste de ton réseau.
4. Sur chaque téléphone : ouvrir `https://<machine>.<tailnet>.ts.net` dans Chrome → ⋮ → *Installer l'application* (Safari : Partager → *Sur l'écran d'accueil*), puis saisir son code.

## Démarrage automatique (systemd utilisateur)

`~/.config/systemd/user/radiateurs.service` :

```ini
[Unit]
Description=PWA radiateurs Cozytouch
After=network-online.target

[Service]
WorkingDirectory=%h/IdeaProjects/cozytouch-pwa
ExecStart=/usr/bin/env node server.js
Restart=on-failure

[Install]
WantedBy=default.target
```

```
systemctl --user enable --now radiateurs
loginctl enable-linger $USER   # pour qu'il tourne sans session ouverte
```

## Notes

- Le menu ⋯ d'une carte affiche tous les états bruts et les commandes du radiateur : utile si un modèle se comporte différemment.
- Après un échec de connexion Cozytouch, le serveur attend 60 s avant de réessayer (Overkiz bloque les connexions répétées).
- Le radiateur met quelques secondes à confirmer un changement ; la PWA relit l'état 5 s puis 20 s après chaque commande.
