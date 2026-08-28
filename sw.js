const CACHE_NAME = 'bibliotheque-v16';

self.addEventListener('install', (event)=>{
  self.skipWaiting();
});

self.addEventListener('activate', (event)=>{
  event.waitUntil(
    caches.keys().then(keys =>
      Promise.all(keys.map(k => caches.delete(k))) // on repart d'un cache propre à chaque déploiement
    )
  );
  self.clients.claim();
});

self.addEventListener('fetch', (event)=>{
  const req = event.request;
  const url = new URL(req.url);

  // Code de l'app (HTML/CSS/JS/manifest/icônes) : on ne touche à RIEN.
  // Le navigateur gère lui-même le réseau/cache HTTP normal. C'est le seul moyen
  // d'être certain qu'une mise à jour déployée sur GitHub Pages s'affiche
  // immédiatement, sans piège de cache qui sert une vieille version.
  if(url.origin === self.location.origin){
    return;
  }

  // Appels JSON vers les API (Google Books, Open Library) : on laisse passer
  // directement au réseau, sans interception, pour ne jamais risquer de casser
  // ou de figer une recherche.
  if(req.destination !== 'image'){
    return;
  }

  // Images de couverture externes : cache-first pour la lecture hors-ligne
  event.respondWith(
    caches.match(req).then(cached => {
      if(cached) return cached;
      return fetch(req).then(res => {
        if(res && res.status === 200){
          const clone = res.clone();
          caches.open(CACHE_NAME).then(cache => cache.put(req, clone));
        }
        return res;
      }).catch(()=> cached);
    })
  );
});
