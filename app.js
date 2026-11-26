'use strict';

/* ============ Stockage ============ */
const STORAGE_KEY = 'biblio-books-v1';

// Stockage principal : IndexedDB (plusieurs centaines de Mo possibles, contre
// ~5 Mo pour localStorage, vite saturé par les photos de tranches). L'ancien
// localStorage est relu une seule fois pour migrer, puis sert de secours si
// IndexedDB est indisponible (navigation privée de certains navigateurs).
const DB_NAME = 'ma-bibliotheque';
const DB_STORE = 'kv';
let dbPromise = null;
function idbOpen(){
  if(!dbPromise){
    dbPromise = new Promise((resolve, reject)=>{
      if(!('indexedDB' in window)) return reject(new Error('IndexedDB indisponible'));
      const req = indexedDB.open(DB_NAME, 1);
      req.onupgradeneeded = () => req.result.createObjectStore(DB_STORE);
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
  }
  return dbPromise;
}
async function idbGet(key){
  const db = await idbOpen();
  return new Promise((resolve, reject)=>{
    const req = db.transaction(DB_STORE, 'readonly').objectStore(DB_STORE).get(key);
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}
async function idbSet(key, value){
  const db = await idbOpen();
  return new Promise((resolve, reject)=>{
    const tx = db.transaction(DB_STORE, 'readwrite');
    tx.objectStore(DB_STORE).put(value, key);
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
    tx.onabort = () => reject(tx.error);
  });
}

async function loadBooks(){
  try{
    const stored = await idbGet(STORAGE_KEY);
    if(Array.isArray(stored)) return normalizeBooks(stored);
  }catch(e){
    console.warn('Lecture IndexedDB échouée, repli sur localStorage', e);
  }
  try{
    const raw = localStorage.getItem(STORAGE_KEY);
    const list = normalizeBooks(raw ? JSON.parse(raw) : []);
    if(list.length) idbSet(STORAGE_KEY, list).catch(()=>{}); // migration (l'ancienne copie est conservée)
    return list;
  }catch(e){
    console.warn('Lecture localStorage échouée', e);
    return [];
  }
}

function normalizeBooks(parsed){
  if(!Array.isArray(parsed)) return [];
  return parsed
    .filter(b => b && typeof b === 'object' && (b.title || b.series))
    .map(b => {
      // Rétrocompatibilité : avant, un seul champ `cover` servait à la fois pour
      // la couverture (API/URL) et pour une photo perso de tranche. Une photo
      // perso est TOUJOURS une data URL (jamais une URL http), donc on peut
      // migrer automatiquement et sans perte vers les deux champs séparés.
      let cover = b.cover || '';
      let spinePhoto = b.spinePhoto || '';
      if(!spinePhoto && cover.indexOf('data:') === 0){
        spinePhoto = cover;
        cover = '';
      }
      return {
        ...b,
        id: b.id || uid(),
        title: String(b.title || b.series),
        type: TYPE_LABELS[b.type] ? b.type : 'livre',
        volume: (b.volume === '' || b.volume == null || isNaN(parseInt(b.volume,10))) ? null : parseInt(b.volume,10),
        addedAt: b.addedAt || new Date().toISOString(),
        read: !!b.read,
        owned: b.owned !== false, // absent = possédé (livres enregistrés avant ce statut)
        cover,
        spinePhoto
      };
    });
}

let saveErrorShown = false;
function saveBooks(list){
  idbSet(STORAGE_KEY, list).catch(err => {
    console.warn('Écriture IndexedDB échouée, repli sur localStorage', err);
    try{
      localStorage.setItem(STORAGE_KEY, JSON.stringify(list));
    }catch(e){
      if(!saveErrorShown){
        saveErrorShown = true;
        alert("Attention : impossible d'enregistrer, la mémoire du navigateur est pleine. Exporte ta bibliothèque (Statistiques → Exporter) pour ne rien perdre.");
      }
    }
  });
}
let books = [];

/* ============ Utilitaires ============ */
function uid(){
  return 'b' + Date.now().toString(36) + Math.random().toString(36).slice(2,7);
}

// Palette de "reliures" — couleur assignée de façon stable selon le titre
const SPINE_PALETTE = [
  '#7a1f2b','#2f5233','#1f3350','#a8721b','#b6532c',
  '#556b2f','#5b3256','#2f6a63','#8a3b12','#4b3a86'
];
function hashColor(str){
  let h = 0;
  for(let i=0;i<str.length;i++){ h = (h*31 + str.charCodeAt(i)) >>> 0; }
  return SPINE_PALETTE[h % SPINE_PALETTE.length];
}

const TYPE_LABELS = { manga:'Manga', bd:'BD', livre:'Livre' };
const TYPE_PREFIX = { manga:'MA', bd:'BD', livre:'LV' };

function callNumber(book){
  const seriesCode = (book.series || book.title || 'XXX')
    .replace(/[^a-zA-Z]/g,'').toUpperCase().slice(0,3).padEnd(3,'X');
  const vol = book.volume != null ? String(book.volume).padStart(3,'0') : '000';
  return `${TYPE_PREFIX[book.type] || 'LV'}-${seriesCode}-${vol}`;
}

// Sépare "Bleach 1" / "One Piece tome 12" / "Dune" -> {title, volume}
function parseInput(text){
  text = text.trim();
  const m = text.match(/^(.*?)[\s]*(?:,)?\s*(?:tome|t\.?|vol\.?|volume|#)?\s*(\d{1,4})\s*$/i);
  if(m && m[1].trim().length > 0 && m[2]){
    return { title: m[1].trim(), volume: parseInt(m[2],10) };
  }
  return { title: text, volume: null };
}

/* ============ Recherche de couverture (Google Books + Open Library en secours) ============ */
let lastSearchErrors = [];

// Sans clé, Google Books partage un quota commun à tous les utilisateurs et
// répond très souvent « 429 » (quota dépassé). On peut saisir sa propre clé
// gratuite (gardée uniquement dans ce navigateur, jamais dans le code) ; et dès
// qu'un 429/403 arrive, on arrête de solliciter Google pendant 10 minutes.
const GOOGLE_KEY_STORAGE = 'biblio-google-key';
let googleBlockedUntil = 0;
function googleKey(){
  try{ return (localStorage.getItem(GOOGLE_KEY_STORAGE) || '').trim(); }catch(e){ return ''; }
}
async function fetchGoogleBooks(q, max){
  if(Date.now() < googleBlockedUntil) throw new Error('Google Books en pause (quota dépassé)');
  const key = googleKey();
  const url = `https://www.googleapis.com/books/v1/volumes?q=${encodeURIComponent(q)}&maxResults=${max || 8}&printType=books`
    + (key ? `&key=${encodeURIComponent(key)}` : '');
  const res = await fetch(url);
  if(res.status === 429 || res.status === 403){
    googleBlockedUntil = Date.now() + 10 * 60 * 1000;
    throw new Error(`Google Books HTTP ${res.status} (quota dépassé${key ? ' ou clé invalide' : ' — ajoute ta clé dans Statistiques'})`);
  }
  if(!res.ok) throw new Error('Google Books HTTP ' + res.status);
  const data = await res.json();
  return data.items || [];
}

function volToInfo(info, fallbackTitle){
  let cover = info.imageLinks
    ? (info.imageLinks.thumbnail || info.imageLinks.smallThumbnail || '')
    : '';
  cover = cover.replace('http://','https://').replace('&edge=curl','').replace('zoom=1','zoom=2');
  const categories = (info.categories || []).join(' ').toLowerCase();
  let guessedType = 'livre';
  if(categories.includes('comic') || categories.includes('manga')) guessedType = 'manga';
  else if(categories.includes('graphic')) guessedType = 'bd';
  return {
    title: info.title || fallbackTitle,
    author: (info.authors || []).join(', '),
    publisher: info.publisher || '',
    cover,
    guessedType,
    source: 'Google Books'
  };
}

// Vérifie que le numéro de tome demandé apparaît vraiment comme un nombre isolé
// dans le titre/sous-titre de la fiche (évite de confondre "1" avec "10", "18"…).
function volumeMatches(info, volume){
  if(volume == null) return true;
  const text = `${info.title || ''} ${info.subtitle || ''}`;
  const nums = text.match(/\d+/g);
  if(!nums) return false;
  return nums.some(n => parseInt(n, 10) === volume);
}

// Essaie plusieurs formulations de requête (le catalogue Google Books est
// surtout indexé en anglais : "vol"/"volume" fonctionne souvent mieux que "tome"),
// et ne retient que les résultats dont le numéro de tome est confirmé.
async function searchGoogleBooks(title, volume){
  const queries = [];
  if(volume != null){
    queries.push(`${title} vol ${volume}`);
    queries.push(`${title} tome ${volume}`);
    queries.push(`${title} volume ${volume}`);
    queries.push(`intitle:${title} ${volume}`);
  }
  queries.push(title);

  let firstUsableResult = null; // meilleur résultat trouvé, même sans tome confirmé
  let anySucceeded = false;

  for(const q of queries){
    try{
      const items = await fetchGoogleBooks(q);
      anySucceeded = true;
      let matchedCoverHere = false;
      for(const item of items){
        const info = item.volumeInfo || {};
        const parsed = volToInfo(info, title);
        const matches = volumeMatches(info, volume);
        if(!firstUsableResult || (matches && !firstUsableResult.volumeConfirmed)){
          firstUsableResult = { ...parsed, volumeConfirmed: matches };
        }
        if(matches && parsed.cover){
          matchedCoverHere = true;
          lastSearchErrors.push(`Google Books ("${q}") : ${items.length} résultat(s), tome ${volume} confirmé, couverture ✓`);
          return { ...parsed, volumeConfirmed: true };
        }
      }
      lastSearchErrors.push(`Google Books ("${q}") : ${items.length} résultat(s)${matchedCoverHere ? '' : ', pas de correspondance de tome avec couverture'}`);
    }catch(e){
      lastSearchErrors.push('Google Books ("' + q + '") : ÉCHEC — ' + e.message);
      console.warn('Recherche Google Books échouée pour', q, e);
      if(Date.now() < googleBlockedUntil) break; // inutile d'insister : on passe à Open Library
    }
  }
  if(!anySucceeded && !firstUsableResult) throw new Error(lastSearchErrors[lastSearchErrors.length-1] || 'échec inconnu');
  return firstUsableResult;
}

// Open Library : bonne couverture pour les romans/BD occidentaux, sert de filet
// de sécurité quand Google Books ne renvoie rien (quota, réseau, pas de fiche).
async function searchOpenLibrary(title, volume){
  const q = volume != null ? `${title} ${volume}` : title;
  const url = `https://openlibrary.org/search.json?q=${encodeURIComponent(q)}&limit=6`;
  try{
    const res = await fetch(url);
    if(!res.ok) throw new Error('Open Library HTTP ' + res.status);
    const data = await res.json();
    const docs = data.docs || [];
    for(const doc of docs){
      const matches = volume == null || volumeMatches({title: doc.title}, volume);
      if(doc.cover_i && matches){
        lastSearchErrors.push(`Open Library ("${q}") : ${docs.length} résultat(s), tome confirmé, couverture ✓`);
        return {
          title: doc.title || title,
          author: (doc.author_name || []).join(', '),
          publisher: (doc.publisher || [])[0] || '',
          cover: `https://covers.openlibrary.org/b/id/${doc.cover_i}-L.jpg`,
          guessedType: 'livre',
          source: 'Open Library',
          volumeConfirmed: true
        };
      }
    }
    lastSearchErrors.push(`Open Library ("${q}") : ${docs.length} résultat(s), pas de correspondance de tome avec couverture`);
    return docs.length ? {
      title: docs[0].title || title,
      author: (docs[0].author_name || []).join(', '),
      publisher: (docs[0].publisher || [])[0] || '',
      cover: '',
      guessedType: 'livre',
      source: 'Open Library',
      volumeConfirmed: false
    } : null;
  }catch(e){
    lastSearchErrors.push('Open Library ("' + q + '") : ÉCHEC — ' + e.message);
    console.warn('Recherche Open Library échouée', e);
    return null;
  }
}

// Combine les deux sources : Google Books d'abord (meilleur pour mangas/BD),
// puis Open Library si aucune couverture n'a été trouvée.
// Priorité absolue : une couverture dont le numéro de tome est confirmé.
async function searchBookInfo(title, volume){
  let result = null;
  let googleFailed = false;
  try{
    result = await searchGoogleBooks(title, volume);
  }catch(e){
    googleFailed = true;
  }
  if(result && result.cover && result.volumeConfirmed) return result;

  const olResult = await searchOpenLibrary(title, volume);
  if(olResult && olResult.cover && olResult.volumeConfirmed) return olResult;

  // Aucune couverture avec tome confirmé : on garde le meilleur résultat texte qu'on ait
  // (auteur/éditeur, éventuellement une couverture non confirmée) plutôt que de mettre
  // une mauvaise image automatiquement.
  const fallback = (result && (result.author || result.publisher)) ? result
    : (olResult && (olResult.author || olResult.publisher)) ? olResult
    : result || olResult;
  if(fallback) fallback.cover = ''; // on ne propose jamais une couverture non confirmée automatiquement
  return fallback || (googleFailed ? { failed: true } : null);
}

/* ============ Rendu ============ */
const libraryEl = document.getElementById('library');
const emptyState = document.getElementById('emptyState');
let activeFilter = 'tous';

function groupBooks(list){
  const groups = new Map();
  for(const b of list){
    const key = (b.series || b.title).toLowerCase();
    if(!groups.has(key)) groups.set(key, []);
    groups.get(key).push(b);
  }
  for(const arr of groups.values()){
    arr.sort((a,b)=>{
      const av = (a.volume === null || a.volume === undefined) ? 0 : a.volume;
      const bv = (b.volume === null || b.volume === undefined) ? 0 : b.volume;
      return av - bv;
    });
  }
  return groups;
}

// Largeur "papier" fixe par rayon pour les tranches sans photo perso — un manga
// réel est fin et uniforme, une BD ou un roman un peu plus large.
// Gabarit STRICT par rayon (largeur × hauteur) — appliqué à l'identique à toutes
// les tranches d'un même rayon, qu'elles aient une photo perso ou non. Dans la
// vraie vie, tous les tomes d'une collection font la même taille : on l'impose ici.
const TYPE_SPINE_SIZE = {
  manga: { w: 38, h: 200 },
  bd:    { w: 22, h: 280 },
  livre: { w: 44, h: 230 }
};
function spineSize(type){ return TYPE_SPINE_SIZE[type] || TYPE_SPINE_SIZE.manga; }
function spineRatio(type){ const s = spineSize(type); return s.w / s.h; }

function renderSpine(book, index){
  const el = document.createElement('div');
  el.className = 'spine';
  if(!book.owned) el.classList.add('not-owned');
  el.style.setProperty('--spine-color', hashColor(book.series || book.title));

  const size = spineSize(book.type);
  el.style.width = size.w + 'px';
  el.style.height = size.h + 'px';
  el.style.animationDelay = (Math.min(index,18) * 25) + 'ms';

  el.tabIndex = 0;
  el.setAttribute('role','button');
  const statusLabel = !book.owned ? ', à acquérir' : (book.read ? ', lu' : ', à lire');
  el.setAttribute('aria-label', `${book.title}${book.volume ? ' tome '+book.volume : ''}${statusLabel}`);

  // IMPORTANT : seule une vraie photo de tranche prise par l'utilisateur s'affiche
  // sur l'étagère. La couverture trouvée en ligne (Google Books / Open Library)
  // est un visuel de face, pas de tranche — l'utiliser ici la déformerait ou
  // donnerait une fausse tranche. Elle n'apparaît que dans la fiche détail.
  // La photo remplit exactement le gabarit fixe du rayon (object-fit: cover) :
  // aucune tranche photo ne sera jamais plus large qu'une autre du même rayon.
  if(book.spinePhoto){
    el.classList.add('has-spine-photo');
    const img = document.createElement('img');
    img.className = 'spine-photo-img';
    img.src = book.spinePhoto;
    img.alt = '';
    img.loading = 'lazy';
    img.addEventListener('error', ()=>{ el.classList.remove('has-spine-photo'); img.remove(); });
    el.appendChild(img);
  }

  // Léger relief façon tranche de livre (arête gauche claire, ombre droite)
  const relief = document.createElement('div');
  relief.className = 'spine-relief';
  el.appendChild(relief);

  const cap = document.createElement('div');
  cap.className = 'spine-cap';
  el.appendChild(cap);

  const titleEl = document.createElement('div');
  titleEl.className = 'spine-title';
  titleEl.textContent = book.title + (book.volume != null ? ` — T.${book.volume}` : '');
  el.appendChild(titleEl);

  const callEl = document.createElement('div');
  callEl.className = 'spine-call';
  callEl.textContent = !book.owned ? 'À acquérir' : callNumber(book);
  el.appendChild(callEl);

  if(book.owned && book.read){
    const dot = document.createElement('div');
    dot.className = 'spine-read-dot';
    dot.title = 'Lu';
    el.appendChild(dot);
  }
  if(!book.owned){
    const badge = document.createElement('div');
    badge.className = 'spine-missing-badge';
    badge.textContent = '+';
    badge.title = 'À acquérir';
    el.appendChild(badge);
  }

  el.addEventListener('click', ()=>openDetail(book.id));
  el.addEventListener('keydown', (e)=>{ if(e.key==='Enter' || e.key===' ') { e.preventDefault(); openDetail(book.id);} });

  return el;
}

/* ============ Mode d'affichage : étagère ou grille de couvertures ============ */
const VIEW_MODE_KEY = 'biblio-view-mode-v1';
const gridViewEl = document.getElementById('gridView');
let viewMode = localStorage.getItem(VIEW_MODE_KEY) === 'grid' ? 'grid' : 'shelf';

function setViewMode(mode){
  viewMode = mode;
  localStorage.setItem(VIEW_MODE_KEY, mode);
  document.querySelectorAll('.view-toggle-btn').forEach(btn=>{
    btn.classList.toggle('active', btn.dataset.view === mode);
  });
  render();
}
document.querySelectorAll('.view-toggle-btn').forEach(btn=>{
  btn.addEventListener('click', ()=>setViewMode(btn.dataset.view));
});
// Applique l'état initial des boutons au chargement (avant le premier render)
document.querySelectorAll('.view-toggle-btn').forEach(btn=>{
  btn.classList.toggle('active', btn.dataset.view === viewMode);
});

let collectionQuery = '';
function normText(s){
  return String(s || '').toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '');
}
function matchesQuery(b){
  if(!collectionQuery) return true;
  const hay = normText(`${b.title} ${b.series || ''} ${b.author || ''} ${b.publisher || ''} ${b.volume != null ? 't' + b.volume + ' ' + b.volume : ''}`);
  return normText(collectionQuery).split(/\s+/).filter(Boolean).every(w => hay.includes(w));
}

function render(){
  const searched = books.filter(matchesQuery);
  const filtered = activeFilter === 'tous' ? searched : searched.filter(b=>b.type===activeFilter);

  // compteurs sur les onglets + sous-titre
  document.querySelectorAll('.tab').forEach(t=>{
    const n = t.dataset.filter === 'tous' ? searched.length : searched.filter(b=>b.type===t.dataset.filter).length;
    const span = t.querySelector('.n');
    if(span) span.textContent = books.length ? n : '';
  });
  const sub = document.getElementById('brandSubtitle');
  if(sub){
    const owned = books.filter(b=>b.owned).length;
    sub.textContent = books.length ? `${owned} volume${owned>1?'s':''} sur l'étagère` : 'Livres, mangas & BD';
  }
  document.getElementById('collectionBar').hidden = books.length === 0;

  libraryEl.innerHTML = '';
  gridViewEl.innerHTML = '';
  const isEmpty = filtered.length === 0;
  emptyState.hidden = !isEmpty;
  libraryEl.hidden = isEmpty || viewMode !== 'shelf';
  gridViewEl.hidden = isEmpty || viewMode !== 'grid';
  if(isEmpty){
    const noBooks = books.length === 0;
    document.getElementById('emptyIcon').textContent = noBooks ? '🪵' : '🔍';
    document.getElementById('emptyTitle').textContent = noBooks ? "L'étagère est vide"
      : collectionQuery ? `Rien pour « ${collectionQuery} »` : 'Rien dans ce rayon';
    document.getElementById('emptyText').textContent = noBooks
      ? 'Ajoute ton premier livre, manga ou BD : tape son titre avec le numéro de tome, ou scanne son code-barres.'
      : collectionQuery ? 'Essaie un autre mot, ou ajoute ce livre avec le champ du haut.' : "Ce rayon n'a encore aucun volume.";
    document.getElementById('emptyActions').hidden = !noBooks;
    return;
  }

  const sections = activeFilter === 'tous'
    ? [
        {key:'manga', label:'Mangas'},
        {key:'bd', label:'BD'},
        {key:'livre', label:'Livres'}
      ]
    : [{key:activeFilter, label:TYPE_LABELS[activeFilter]+'s'}];

  if(viewMode === 'grid') renderGridView(sections, filtered);
  else renderShelfView(sections, filtered);
}

function renderShelfView(sections, filtered){
  for(const section of sections){
    const items = filtered.filter(b=>b.type===section.key);
    if(items.length === 0) continue;

    const sectionEl = document.createElement('div');
    sectionEl.className = 'shelf-section';

    const heading = document.createElement('h2');
    heading.className = 'shelf-heading';
    heading.innerHTML = `${section.label} <span class="count">${items.length} volume${items.length>1?'s':''}</span>`;
    sectionEl.appendChild(heading);

    const plank = document.createElement('div');
    plank.className = 'shelf-plank';

    const groups = groupBooks(items);
    // trier les groupes par titre de série
    const sortedKeys = [...groups.keys()].sort((a,b)=>a.localeCompare(b));
    let spineIndex = 0;
    for(const key of sortedKeys){
      for(const book of groups.get(key)){
        plank.appendChild(renderSpine(book, spineIndex++));
      }
    }
    sectionEl.appendChild(plank);
    libraryEl.appendChild(sectionEl);
  }
}

function renderGridView(sections, filtered){
  for(const section of sections){
    const items = filtered.filter(b=>b.type===section.key);
    if(items.length === 0) continue;

    const sectionEl = document.createElement('div');
    sectionEl.className = 'grid-section';

    const heading = document.createElement('h2');
    heading.className = 'grid-heading';
    heading.innerHTML = `${section.label} <span class="count">${items.length} volume${items.length>1?'s':''}</span>`;
    sectionEl.appendChild(heading);

    const grid = document.createElement('div');
    grid.className = 'grid-view-cards';

    const groups = groupBooks(items);
    const sortedKeys = [...groups.keys()].sort((a,b)=>a.localeCompare(b));
    for(const key of sortedKeys){
      for(const book of groups.get(key)){
        grid.appendChild(renderGridCard(book));
      }
    }
    sectionEl.appendChild(grid);
    gridViewEl.appendChild(sectionEl);
  }
}

function renderGridCard(book){
  const card = document.createElement('div');
  card.className = 'grid-card';
  if(!book.owned) card.classList.add('not-owned');
  card.tabIndex = 0;
  card.setAttribute('role','button');
  const statusLabel = !book.owned ? ', à acquérir' : (book.read ? ', lu' : ', à lire');
  card.setAttribute('aria-label', `${book.title}${book.volume ? ' tome '+book.volume : ''}${statusLabel}`);

  const coverWrap = document.createElement('div');
  coverWrap.className = 'grid-card-cover-wrap';

  // Priorité à la couverture "façade" (API/URL) ; à défaut la photo de tranche
  // perso ; sinon une pastille de couleur avec les initiales du titre.
  const imgSrc = book.cover || book.spinePhoto || '';
  if(imgSrc){
    const img = document.createElement('img');
    img.className = 'grid-card-cover';
    img.src = imgSrc;
    img.alt = '';
    img.loading = 'lazy';
    img.addEventListener('error', ()=>{ // couverture en ligne disparue : pastille à la place
      const ph = document.createElement('div');
      ph.className = 'grid-card-cover-placeholder';
      ph.style.background = hashColor(book.series || book.title);
      ph.textContent = book.title.slice(0,2).toUpperCase();
      img.replaceWith(ph);
    });
    coverWrap.appendChild(img);
  } else {
    const ph = document.createElement('div');
    ph.className = 'grid-card-cover-placeholder';
    ph.style.background = hashColor(book.series || book.title);
    ph.textContent = book.title.slice(0,2).toUpperCase();
    coverWrap.appendChild(ph);
  }

  const badge = document.createElement('span');
  if(!book.owned){
    badge.className = 'grid-card-badge badge-missing';
    badge.textContent = 'À acquérir';
  } else if(book.read){
    badge.className = 'grid-card-badge badge-read';
    badge.textContent = 'Lu';
  } else {
    badge.className = 'grid-card-badge badge-toread';
    badge.textContent = 'À lire';
  }
  coverWrap.appendChild(badge);
  card.appendChild(coverWrap);

  const title = document.createElement('p');
  title.className = 'grid-card-title';
  title.textContent = book.title + (book.volume != null ? ` — T.${book.volume}` : '');
  card.appendChild(title);

  card.addEventListener('click', ()=>openDetail(book.id));
  card.addEventListener('keydown', (e)=>{ if(e.key==='Enter' || e.key===' '){ e.preventDefault(); openDetail(book.id); } });

  return card;
}

/* ============ Ajout ============ */
const searchForm = document.getElementById('searchForm');
const searchInput = document.getElementById('searchInput');
const searchBtn = document.getElementById('searchBtn');
const searchStatus = document.getElementById('searchStatus');

const addModal = document.getElementById('addModal');
const addCoverImg = document.getElementById('addCoverImg');
const addCoverPlaceholder = document.getElementById('addCoverPlaceholder');
const addTitle = document.getElementById('addTitle');
const addVolume = document.getElementById('addVolume');
const addAuthor = document.getElementById('addAuthor');
const addPublisher = document.getElementById('addPublisher');
const addType = document.getElementById('addType');
const addCoverUrl = document.getElementById('addCoverUrl');
const manualSearchLink = document.getElementById('manualSearchLink');
const addSpinePhotoImg = document.getElementById('addSpinePhotoImg');
const addSpinePhotoPlaceholder = document.getElementById('addSpinePhotoPlaceholder');

let pendingSeries = '';
let pendingSpinePhoto = ''; // photo perso de la tranche (jamais confondue avec la couverture API)

function updateAddCoverPreview(){
  const url = addCoverUrl.value.trim();
  if(url){
    addCoverImg.src = url;
    addCoverImg.hidden = false;
    addCoverPlaceholder.hidden = true;
  } else {
    addCoverImg.hidden = true;
    addCoverPlaceholder.hidden = false;
  }
}
addCoverUrl.addEventListener('input', updateAddCoverPreview);

function updateAddSpinePreview(){
  const btn = document.getElementById('addSpinePhotoRemove');
  if(pendingSpinePhoto){
    addSpinePhotoImg.src = pendingSpinePhoto;
    addSpinePhotoImg.hidden = false;
    addSpinePhotoPlaceholder.hidden = true;
    btn.hidden = false;
  } else {
    addSpinePhotoImg.hidden = true;
    addSpinePhotoPlaceholder.hidden = false;
    btn.hidden = true;
  }
}
document.getElementById('addSpinePhotoRemove').addEventListener('click', ()=>{
  pendingSpinePhoto = '';
  updateAddSpinePreview();
});

document.getElementById('addNotOwned').addEventListener('change', (e)=>{
  document.getElementById('addCoverSection').classList.toggle('is-disabled', e.target.checked);
});

// Lit une photo et la réduit à 2000 px max : une photo de téléphone (12-50 Mpx)
// saturait la mémoire et rendait la détection des tranches très lente, voire
// plantait sur iPhone (limite de taille des canvas).
function fileToDataUrl(file, maxSide = 2000){
  return new Promise((resolve, reject)=>{
    const reader = new FileReader();
    reader.onerror = () => reject(new Error('Lecture du fichier échouée'));
    reader.onload = () => {
      const img = new Image();
      img.onerror = () => reject(new Error("Ce fichier n'est pas une image lisible"));
      img.onload = () => {
        const scale = Math.min(1, maxSide / Math.max(img.naturalWidth, img.naturalHeight));
        if(scale === 1) return resolve(reader.result);
        const canvas = document.createElement('canvas');
        canvas.width = Math.round(img.naturalWidth * scale);
        canvas.height = Math.round(img.naturalHeight * scale);
        canvas.getContext('2d').drawImage(img, 0, 0, canvas.width, canvas.height);
        resolve(canvas.toDataURL('image/jpeg', 0.9));
      };
      img.src = reader.result;
    };
    reader.readAsDataURL(file);
  });
}

const addCoverPhoto = document.getElementById('addCoverPhoto');
addCoverPhoto.addEventListener('change', async ()=>{
  const file = addCoverPhoto.files[0];
  if(!file) return;
  try{
    const dataUrl = await fileToDataUrl(file);
    cropGuideRatio = spineRatio(addType.value);
    cropReturnModal = 'addModal';
    closeModal('addModal'); // évite d'empiler deux modales ouvertes en même temps
    openCropper(dataUrl, 'single', 'add');
  }catch(e){
    searchStatus.textContent = "Impossible d'utiliser cette photo : " + e.message;
  }
  addCoverPhoto.value = '';
});

searchForm.addEventListener('submit', async (e)=>{
  e.preventDefault();
  const raw = searchInput.value.trim();
  if(!raw) return;

  const { title, volume } = parseInput(raw);
  pendingSeries = title;
  lastSearchErrors = [];

  searchBtn.disabled = true;
  searchBtn.classList.add('is-loading');
  searchStatus.textContent = `Recherche de « ${title}${volume != null ? ' T.' + volume : ''} »…`;

  const result = await searchBookInfo(title, volume);

  searchBtn.disabled = false;
  searchBtn.classList.remove('is-loading');

  if(result && result.failed){
    searchStatus.textContent = "Impossible de contacter Internet — vérifie ta connexion. Tu peux compléter à la main.";
  } else if(result && result.cover){
    searchStatus.textContent = `Couverture trouvée et tome confirmé (${result.source}).`;
  } else if(result && (result.author || result.publisher)){
    searchStatus.textContent = "Fiche trouvée mais pas de couverture fiable pour ce tome précis — colle une image ci-dessous si tu en as une.";
  } else {
    searchStatus.textContent = "Aucune fiche fiable trouvée en ligne pour ce tome — tu peux compléter à la main.";
  }
  document.getElementById('keyHint').hidden = !(googleBlockedUntil > Date.now() && !googleKey());

  addTitle.value = title;
  addVolume.value = volume != null ? volume : '';
  addAuthor.value = (result && !result.failed) ? result.author || '' : '';
  addPublisher.value = (result && !result.failed) ? result.publisher || '' : '';
  addCoverUrl.value = (result && !result.failed) ? result.cover || '' : '';
  addType.value = existingSeriesType(title) || ((result && !result.failed && result.guessedType) ? result.guessedType : (lastUsedType || 'manga'));
  document.getElementById('addNotOwned').checked = false;
  pendingSpinePhoto = '';
  updateAddSpinePreview();
  updateAddCoverPreview();

  const q = encodeURIComponent(`${title} ${volume != null ? 'tome '+volume : ''} couverture`.trim());
  manualSearchLink.href = `https://www.google.com/search?q=${q}&tbm=isch`;

  const debugContent = document.getElementById('searchDebugContent');
  if(debugContent){
    debugContent.textContent = lastSearchErrors.length
      ? lastSearchErrors.join('\n')
      : '(aucune requête effectuée)';
  }

  openModal('addModal');
});

let lastUsedType = null;

// Si la série existe déjà dans la bibliothèque, son rayon est la meilleure
// indication possible du bon type (plus fiable que la devinette en ligne).
function existingSeriesType(seriesTitle){
  const key = seriesTitle.toLowerCase();
  const match = books.find(b => (b.series || b.title).toLowerCase() === key);
  return match ? match.type : null;
}

document.getElementById('confirmAdd').addEventListener('click', ()=>{
  const title = addTitle.value.trim();
  if(!title){ addTitle.focus(); return; }
  const volume = addVolume.value !== '' ? parseInt(addVolume.value,10) : null;
  const notOwned = document.getElementById('addNotOwned').checked;
  const book = {
    id: uid(),
    title,
    series: pendingSeries || title,
    volume,
    author: addAuthor.value.trim(),
    publisher: addPublisher.value.trim(),
    type: addType.value,
    cover: notOwned ? '' : addCoverUrl.value.trim(),       // couverture API/URL — fiche détail uniquement
    spinePhoto: notOwned ? '' : pendingSpinePhoto,          // vraie photo de tranche — étagère uniquement
    read: false,
    owned: !notOwned,
    addedAt: new Date().toISOString()
  };
  lastUsedType = book.type;
  books.push(book);
  saveBooks(books);
  render();
  pendingSpinePhoto = '';

  const inBatch = batchQueue.length > 0 && batchIndex < batchQueue.length;
  if(inBatch){
    batchIndex++;
    if(batchIndex < batchQueue.length){
      startBatchStep();
      return; // reste ouvert, enchaîne sur la tranche suivante
    }
  }

  document.getElementById('batchProgress').hidden = true;
  batchQueue = [];
  closeModal('addModal');
  searchInput.value = '';
  searchStatus.textContent = '';
  showToast(`📚 « ${title}${volume!=null?' T.'+volume:''} » ${notOwned ? 'ajouté aux livres à acquérir' : "rangé sur l'étagère"}`);
});

let toastTimer = null;
function showToast(text){
  const t = document.getElementById('toast');
  t.textContent = text;
  t.hidden = false;
  t.classList.remove('show');
  void t.offsetWidth; // relance l'animation
  t.classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(()=>{ t.classList.remove('show'); setTimeout(()=>{ t.hidden = true; }, 250); }, 3000);
}

document.getElementById('cancelAdd').addEventListener('click', ()=>{
  const inBatch = batchQueue.length > 0 && batchIndex < batchQueue.length;
  if(inBatch){
    batchIndex++;
    if(batchIndex < batchQueue.length){
      startBatchStep(); // passe cette tranche (ex : pas un vrai livre) et enchaîne
      return;
    }
  }
  document.getElementById('batchProgress').hidden = true;
  batchQueue = [];
  pendingSpinePhoto = '';
  closeModal('addModal');
});

/* ============ Détail ============ */
const detailModal = document.getElementById('detailModal');
let currentDetailId = null;

function openDetail(id){
  const book = books.find(b=>b.id===id);
  if(!book) return;
  currentDetailId = id;

  const coverImg = document.getElementById('detailCover');
  const coverPh = document.getElementById('detailCoverPlaceholder');
  const detailImgSrc = book.cover || book.spinePhoto || '';
  coverPh.style.background = hashColor(book.series || book.title);
  coverPh.textContent = book.title.slice(0,2).toUpperCase();
  coverImg.onerror = () => { coverImg.hidden = true; coverPh.hidden = false; };
  if(detailImgSrc){
    coverImg.src = detailImgSrc;
    coverImg.hidden = false;
    coverPh.hidden = true;
  } else {
    coverImg.removeAttribute('src');
    coverImg.hidden = true;
    coverPh.hidden = false;
  }

  document.getElementById('detailCallNumber').textContent = callNumber(book);
  document.getElementById('detailTitle').textContent = book.title;
  document.getElementById('detailVolume').textContent = book.volume != null ? `Tome ${book.volume}` : '';
  document.getElementById('detailAuthor').textContent = book.author || '—';
  document.getElementById('detailPublisher').textContent = book.publisher || '—';
  document.getElementById('detailType').textContent = TYPE_LABELS[book.type] || '—';
  document.getElementById('detailDate').textContent = new Date(book.addedAt).toLocaleDateString('fr-FR');
  document.getElementById('detailStatus').value = !book.owned ? 'not-owned' : (book.read ? 'read' : 'to-read');
  syncStatusSeg();

  // Réinitialise le panneau d'édition (fermé, pré-rempli avec les valeurs actuelles)
  document.getElementById('editPanel').hidden = true;
  document.getElementById('editType').value = book.type;
  document.getElementById('editCoverUrl').value = book.cover || '';
  pendingEditSpinePhoto = book.spinePhoto || '';
  updateEditSpinePreview();

  openModal('detailModal');
}

document.getElementById('toggleEdit').addEventListener('click', ()=>{
  const panel = document.getElementById('editPanel');
  panel.hidden = !panel.hidden;
});

let pendingEditSpinePhoto = '';

function updateEditSpinePreview(){
  const img = document.getElementById('editSpinePhotoImg');
  const ph = document.getElementById('editSpinePhotoPlaceholder');
  const btn = document.getElementById('editSpinePhotoRemove');
  if(pendingEditSpinePhoto){
    img.src = pendingEditSpinePhoto;
    img.hidden = false;
    ph.hidden = true;
    btn.hidden = false;
  } else {
    img.hidden = true;
    ph.hidden = false;
    btn.hidden = true;
  }
}
document.getElementById('editSpinePhotoRemove').addEventListener('click', ()=>{
  pendingEditSpinePhoto = '';
  updateEditSpinePreview();
});

document.getElementById('editCoverPhoto').addEventListener('change', async (e)=>{
  const file = e.target.files[0];
  if(!file) return;
  try{
    const dataUrl = await fileToDataUrl(file);
    cropGuideRatio = spineRatio(document.getElementById('editType').value);
    cropReturnModal = 'detailModal';
    closeModal('detailModal'); // évite d'empiler deux modales ouvertes en même temps
    openCropper(dataUrl, 'single', 'edit');
  }catch(err){
    alert("Impossible d'utiliser cette photo : " + err.message);
  }
  e.target.value = '';
});

document.getElementById('saveEdit').addEventListener('click', ()=>{
  const book = books.find(b=>b.id===currentDetailId);
  if(!book) return;
  book.type = document.getElementById('editType').value;
  book.cover = document.getElementById('editCoverUrl').value.trim();
  book.spinePhoto = pendingEditSpinePhoto;
  saveBooks(books);
  render();
  openDetail(book.id); // rafraîchit l'affichage de la fiche avec les nouvelles valeurs
  document.getElementById('editPanel').hidden = true;
});

document.getElementById('detailStatus').addEventListener('change', (e)=>{
  const book = books.find(b=>b.id===currentDetailId);
  if(!book) return;
  const v = e.target.value;
  book.owned = (v !== 'not-owned');
  book.read = (v === 'read');
  saveBooks(books);
  render();
  syncStatusSeg();
});

// Boutons de statut (remplacent la liste déroulante, plus rapides au doigt)
function syncStatusSeg(){
  const v = document.getElementById('detailStatus').value;
  document.querySelectorAll('#statusSeg button').forEach(b=>{
    const on = b.dataset.v === v;
    b.classList.toggle('active', on);
    b.setAttribute('aria-checked', on ? 'true' : 'false');
  });
}
document.querySelectorAll('#statusSeg button').forEach(b=>{
  b.addEventListener('click', ()=>{
    const sel = document.getElementById('detailStatus');
    if(sel.value === b.dataset.v) return;
    sel.value = b.dataset.v;
    sel.dispatchEvent(new Event('change'));
  });
});

document.getElementById('deleteBook').addEventListener('click', ()=>{
  if(!currentDetailId) return;
  if(!confirm('Retirer ce livre de la bibliothèque ?')) return;
  books = books.filter(b=>b.id!==currentDetailId);
  saveBooks(books);
  render();
  closeModal('detailModal');
});

/* ============ Statistiques / export / import ============ */
document.getElementById('settingsBtn').addEventListener('click', ()=>{
  const total = books.length;
  const byType = { manga:0, bd:0, livre:0 };
  let readCount = 0, ownedCount = 0, missingCount = 0;
  for(const b of books){
    byType[b.type] = (byType[b.type]||0) + 1;
    if(b.read) readCount++;
    if(b.owned) ownedCount++; else missingCount++;
  }
  const seriesCount = new Set(books.map(b=>(b.series||b.title).toLowerCase())).size;
  const pct = ownedCount ? Math.round(readCount / ownedCount * 100) : 0;
  const tile = (n, label) => `<div class="stat-tile"><strong>${n}</strong><span>${label}</span></div>`;
  document.getElementById('statsBody').innerHTML = `
    <div class="stat-tiles">
      ${tile(total, 'volumes')}${tile(seriesCount, 'séries')}
      ${tile(byType.manga, 'mangas')}${tile(byType.bd, 'BD')}${tile(byType.livre, 'livres')}${tile(missingCount, 'à acquérir')}
    </div>
    <div class="read-progress" aria-label="Lus : ${readCount} sur ${ownedCount}">
      <div class="read-progress-label"><span>Lus</span><span>${readCount} / ${ownedCount} · ${pct} %</span></div>
      <div class="read-progress-bar"><div style="width:${pct}%"></div></div>
    </div>
  `;
  updateKeyBadge();
  document.getElementById('keyResult').textContent = '';
  openModal('statsModal');
});

document.getElementById('exportData').addEventListener('click', ()=>{
  const blob = new Blob([JSON.stringify(books, null, 2)], {type:'application/json'});
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = 'ma-bibliotheque.json';
  a.click();
});

document.getElementById('importData').addEventListener('change', (e)=>{
  const file = e.target.files[0];
  if(!file) return;
  const reader = new FileReader();
  reader.onload = () => {
    try{
      const imported = normalizeBooks(JSON.parse(reader.result));
      if(!imported.length) throw new Error('Format invalide');
      if(confirm(`Importer ${imported.length} livre(s) ? Cela remplacera ta bibliothèque actuelle (${books.length} livre(s)).`)){
        books = imported;
        saveBooks(books);
        render();
        closeModal('statsModal');
      }
    }catch(err){
      alert("Le fichier n'est pas un export valide.");
    }
  };
  reader.readAsText(file);
});

/* ============ Modales génériques ============ */
function openModal(id){
  document.getElementById(id).hidden = false;
  document.body.style.overflow = 'hidden';
}
function closeModal(id){
  document.getElementById(id).hidden = true;
  // ne débloque le défilement que s'il ne reste aucune autre modale ouverte
  const anyOpen = [...document.querySelectorAll('.modal-overlay')].some(m => !m.hidden);
  if(!anyOpen) document.body.style.overflow = '';
}
document.querySelectorAll('[data-close]').forEach(btn=>{
  btn.addEventListener('click', ()=>{
    if(btn.dataset.close === 'scanModal') closeScanModal();
    else if(btn.dataset.close === 'cropModal') closeCropper();
    else closeModal(btn.dataset.close);
  });
});
document.querySelectorAll('.modal-overlay').forEach(overlay=>{
  overlay.addEventListener('click', (e)=>{
    if(e.target === overlay){
      if(overlay.id === 'scanModal') closeScanModal();
      else if(overlay.id === 'cropModal') closeCropper();
      else closeModal(overlay.id);
    }
  });
});
document.addEventListener('keydown', (e)=>{
  if(e.key === 'Escape'){
    // une seule modale à la fois (sinon fermer le recadreur fermait aussi la fiche qu'il rouvre)
    if(!document.getElementById('cropModal').hidden){ closeCropper(); return; }
    if(!document.getElementById('scanModal').hidden){ closeScanModal(); return; }
    const open = [...document.querySelectorAll('.modal-overlay')].find(o => !o.hidden);
    if(open) closeModal(open.id);
  }
});

/* ============ Scan de code-barres ISBN ============ */
let html5QrCode = null;

function closeScanModal(){
  if(html5QrCode){
    html5QrCode.stop().then(()=>{
      try{ html5QrCode.clear(); }catch(e){}
      html5QrCode = null;
    }).catch(()=>{ html5QrCode = null; });
  }
  closeModal('scanModal');
}

// Extrait le nom de série et le numéro de tome depuis un titre renvoyé par
// l'API (ex : "Bleach, Vol. 1: The Death and the Strawberry" -> Bleach / 1)
function extractSeriesAndVolume(title, subtitle){
  // coupe avant « , » « : » « - » ou « Tome 01 » (ex : "One Piece - Édition originale Tome 01" -> One Piece)
  const series = (title || '').split(/[,:]|\s[-–—]\s|\s(?:tome|vol\.?|volume|t\.)\s*\d/i)[0].trim() || title || '';
  const full = `${title || ''} ${subtitle || ''}`;
  const m = full.match(/(?:vol\.?|volume|tome|t\.?)\s*0*(\d{1,4})/i) || full.match(/\b0*(\d{1,4})\b/);
  const volume = m ? parseInt(m[1], 10) : null;
  return { series, volume };
}

// Fiche par ISBN : Google Books d'abord, Open Library en secours (Google est
// souvent bloqué par son quota quand on n'a pas de clé).
async function lookupIsbn(isbn, log){
  try{
    const items = await fetchGoogleBooks('isbn:' + isbn, 1);
    if(items.length){
      const info = items[0].volumeInfo || {};
      let cover = info.imageLinks ? (info.imageLinks.thumbnail || info.imageLinks.smallThumbnail || '') : '';
      cover = cover.replace('http://', 'https://').replace('&edge=curl', '').replace('zoom=1', 'zoom=2');
      log.push('Google Books : fiche trouvée');
      return { title: info.title || '', subtitle: info.subtitle || '', authors: info.authors || [],
        publisher: info.publisher || '', cover, categories: info.categories || [], source: 'Google Books' };
    }
    log.push('Google Books : aucune fiche');
  }catch(e){
    log.push('Google Books : ÉCHEC — ' + e.message);
  }
  try{
    const res = await fetch(`https://openlibrary.org/api/books?bibkeys=ISBN:${isbn}&format=json&jscmd=data`);
    if(!res.ok) throw new Error('HTTP ' + res.status);
    const d = (await res.json())['ISBN:' + isbn];
    if(d){
      log.push('Open Library : fiche trouvée');
      return { title: d.title || '', subtitle: d.subtitle || '', authors: (d.authors || []).map(a => a.name),
        publisher: ((d.publishers || [])[0] || {}).name || '',
        cover: d.cover ? (d.cover.large || d.cover.medium || '') : '',
        categories: (d.subjects || []).map(s => s.name || ''), source: 'Open Library' };
    }
    log.push('Open Library : aucune fiche');
  }catch(e){
    log.push('Open Library : ÉCHEC — ' + e.message);
  }
  return null;
}

async function handleIsbnScan(isbn){
  const scanStatus = document.getElementById('scanStatus');
  isbn = String(isbn).replace(/[^0-9X]/gi, '');
  scanStatus.textContent = `Recherche du livre (ISBN ${isbn})…`;
  try{
    const log = [];
    const info = await lookupIsbn(isbn, log);
    if(!info){
      scanStatus.textContent = "Aucune fiche trouvée pour ce code-barres — tu peux l'ajouter à la main (ferme et tape le titre).";
      return;
    }
    const { series, volume } = extractSeriesAndVolume(info.title || '', info.subtitle || '');
    pendingSeries = series;

    const cover = info.cover;
    const categories = (info.categories || []).join(' ').toLowerCase();
    let guessedType = 'livre';
    if(categories.includes('comic') || categories.includes('manga')) guessedType = 'manga';
    else if(categories.includes('graphic')) guessedType = 'bd';

    addTitle.value = series;
    addVolume.value = volume != null ? volume : '';
    addAuthor.value = (info.authors || []).join(', ');
    addPublisher.value = info.publisher || '';
    addCoverUrl.value = cover;
    addType.value = existingSeriesType(series) || guessedType;
    document.getElementById('addNotOwned').checked = false;
    pendingSpinePhoto = '';
    updateAddSpinePreview();
    updateAddCoverPreview();

    searchStatus.textContent = cover
      ? `Livre identifié par ISBN (${isbn}) — édition exacte, couverture fiable.`
      : `Livre identifié par ISBN (${isbn}), mais aucune couverture disponible pour cette édition.`;
    const debugContent = document.getElementById('searchDebugContent');
    if(debugContent){
      debugContent.textContent = `Scan ISBN : ${isbn}\n${log.join('\n')}\nTitre renvoyé par ${info.source} : "${info.title || ''}"${info.subtitle ? ' — ' + info.subtitle : ''}`;
    }

    closeScanModal();
    openModal('addModal');
  }catch(e){
    scanStatus.textContent = 'Erreur pendant la recherche : ' + e.message;
  }
}

document.getElementById('scanBtn').addEventListener('click', async ()=>{
  openModal('scanModal');
  const scanStatus = document.getElementById('scanStatus');

  if(typeof Html5Qrcode === 'undefined'){
    scanStatus.textContent = "Le scanner n'a pas pu se charger (connexion Internet nécessaire la première fois). Tu peux ajouter le livre à la main.";
    return;
  }

  scanStatus.textContent = 'Ouverture de la caméra…';
  html5QrCode = new Html5Qrcode('scanReader', {
    formatsToSupport: [
      Html5QrcodeSupportedFormats.EAN_13,
      Html5QrcodeSupportedFormats.EAN_8,
      Html5QrcodeSupportedFormats.UPC_A
    ],
    verbose: false
  });

  try{
    await html5QrCode.start(
      { facingMode: 'environment' },
      { fps: 10, qrbox: { width: 260, height: 130 } },
      (decodedText) => {
        scanStatus.textContent = 'Code détecté : ' + decodedText;
        const scanner = html5QrCode;
        html5QrCode = null;
        if(scanner){
          scanner.stop().then(()=>{ try{ scanner.clear(); }catch(e){} }).catch(()=>{});
        }
        handleIsbnScan(decodedText);
      },
      () => { /* échec de lecture image par image : normal, on continue */ }
    );
    // Modale fermée pendant l'ouverture de la caméra : on l'éteint aussitôt
    if(document.getElementById('scanModal').hidden && html5QrCode){
      closeScanModal();
      return;
    }
    scanStatus.textContent = 'Vise le code-barres au dos du livre.';
  }catch(e){
    html5QrCode = null;
    scanStatus.textContent = "Impossible d'accéder à la caméra : " + e.message + " (vérifie les autorisations du navigateur).";
  }
});

/* ============ Outil de recadrage (tranche unique ou plusieurs à la fois) ============ */
let cropMode = 'single';     // 'single' | 'batch'
let cropTargetField = null;  // 'add' | 'edit' (pour le mode single)
let cropReturnModal = null;  // modale à rouvrir après fermeture du recadreur (évite l'empilement)
let cropBoxes = [];          // { id, xPct, yPct, wPct, hPct, el }
let cropGuideRatio = spineRatio('manga'); // ratio largeur/hauteur du gabarit du rayon ciblé
let batchQueue = [];         // dataURLs en attente de saisie (mode batch)
let batchIndex = 0;

const cropImageEl = document.getElementById('cropImage');
const cropStageEl = document.getElementById('cropStage');
const cropBoxesLayer = document.getElementById('cropBoxesLayer');
const cropAddBoxBtn = document.getElementById('cropAddBox');
const cropGuideOverlay = document.getElementById('cropGuideOverlay');

// Ferme la modale de recadrage et rouvre proprement la modale d'où elle a été
// ouverte (ajout ou détail), pour ne jamais avoir deux modales empilées en même temps.
function closeCropper(){
  closeModal('cropModal');
  if(cropReturnModal){
    openModal(cropReturnModal);
    cropReturnModal = null;
  }
}

function clamp(v, min, max){ return Math.max(min, Math.min(max, v)); }

// À partir d'une largeur en %, calcule la hauteur en % qui respecte le ratio du
// gabarit choisi (largeur/hauteur du rayon), en s'appuyant sur les vraies
// dimensions en pixels de la photo. Le cadre reste ainsi toujours aux bonnes
// proportions, que ce soit pour la détection auto ou l'ajout manuel.
function ratioBoxFromWidth(xPct, wPct, ratio){
  const nw = cropImageEl.naturalWidth, nh = cropImageEl.naturalHeight;
  if(!nw || !nh || !ratio) return { xPct, yPct: 4, wPct, hPct: 92 };
  const boxWidthPx = (wPct/100) * nw;
  const boxHeightPx = boxWidthPx / ratio;
  let hPct = clamp((boxHeightPx/nh) * 100, 12, 96);
  const yPct = clamp((100 - hPct) / 2, 1, 44);
  return { xPct, yPct, wPct, hPct };
}

// Affiche un gabarit visuel (rectangle en pointillés) aux proportions exactes
// du rayon sélectionné, pour guider la prise de photo/le cadrage à l'oeil.
function updateCropGuideOverlay(){
  if(cropMode !== 'single' || !cropGuideRatio){
    cropGuideOverlay.hidden = true;
    return;
  }
  const stageRect = cropStageEl.getBoundingClientRect();
  if(!stageRect.width || !stageRect.height){ cropGuideOverlay.hidden = true; return; }
  let h = stageRect.height * 0.84;
  let w = h * cropGuideRatio;
  if(w > stageRect.width * 0.92){
    w = stageRect.width * 0.92;
    h = w / cropGuideRatio;
  }
  cropGuideOverlay.style.width = w + 'px';
  cropGuideOverlay.style.height = h + 'px';
  cropGuideOverlay.hidden = false;
}

// Détecte automatiquement les limites entre tranches en repérant les
// transitions de couleur/luminosité verticales (le bord visible entre deux
// livres posés côte à côte). Analyse une bande horizontale au centre de la
// photo pour éviter le bruit des titres/illustrations en haut ou en bas.
function detectSpineBoundaries(imgEl){
  const w = imgEl.naturalWidth, h = imgEl.naturalHeight;
  if(!w || !h) return [];

  const canvas = document.createElement('canvas');
  canvas.width = w; canvas.height = h;
  const ctx = canvas.getContext('2d');
  ctx.drawImage(imgEl, 0, 0, w, h);

  const bandTop = Math.floor(h * 0.3);
  const bandHeight = Math.max(1, Math.floor(h * 0.4));
  let data;
  try{
    data = ctx.getImageData(0, bandTop, w, bandHeight).data;
  }catch(e){
    return []; // image d'une autre origine sans autorisation pixel — pas de détection possible
  }

  const colLuma = new Float32Array(w);
  for(let x = 0; x < w; x++){
    let sum = 0;
    for(let y = 0; y < bandHeight; y++){
      const idx = (y * w + x) * 4;
      sum += 0.299*data[idx] + 0.587*data[idx+1] + 0.114*data[idx+2];
    }
    colLuma[x] = sum / bandHeight;
  }

  const grad = new Float32Array(w);
  for(let x = 1; x < w; x++){ grad[x] = Math.abs(colLuma[x] - colLuma[x-1]); }

  const radius = 3;
  const smooth = new Float32Array(w);
  for(let x = 0; x < w; x++){
    let sum = 0, count = 0;
    for(let k = -radius; k <= radius; k++){
      const xi = x + k;
      if(xi >= 0 && xi < w){ sum += grad[xi]; count++; }
    }
    smooth[x] = sum / count;
  }

  let mean = 0;
  for(let x = 0; x < w; x++) mean += smooth[x];
  mean /= w;
  const threshold = mean * 1.7;
  const minGap = Math.max(20, w * 0.035);

  const peaks = [];
  for(let x = 2; x < w - 2; x++){
    if(smooth[x] > threshold && smooth[x] >= smooth[x-1] && smooth[x] >= smooth[x+1]){
      if(peaks.length === 0 || x - peaks[peaks.length-1] > minGap){
        peaks.push(x);
      }
    }
  }

  const bounds = [0, ...peaks, w];
  const segments = [];
  for(let i = 0; i < bounds.length - 1; i++){
    const segW = bounds[i+1] - bounds[i];
    if(segW / w < 0.025) continue; // segment trop fin pour être une vraie tranche : bruit
    segments.push({ xPct: bounds[i] / w * 100, wPct: segW / w * 100 });
  }
  return segments;
}

function runAutoDetect(){
  cropBoxes.slice().forEach(b => removeCropBox(b.id));
  const segments = detectSpineBoundaries(cropImageEl);
  if(segments.length >= 2){
    segments.forEach(seg => {
      const box = ratioBoxFromWidth(seg.xPct, seg.wPct, cropGuideRatio);
      addCropBox(box.xPct, box.yPct, box.wPct, box.hPct);
    });
    document.getElementById('cropHint').textContent =
      `${segments.length} tranche(s) détectée(s) automatiquement — ajuste, supprime (✕) ou ajoute un cadre si besoin.`;
  } else {
    const box = ratioBoxFromWidth(4, 14, cropGuideRatio);
    addCropBox(box.xPct, box.yPct, box.wPct, box.hPct);
    document.getElementById('cropHint').textContent =
      "Détection automatique peu concluante sur cette photo — place les cadres à la main (« + Ajouter une tranche »).";
  }
}

function openCropper(dataUrl, mode, targetField){
  cropMode = mode;
  cropTargetField = targetField || null;
  cropBoxes = [];
  cropBoxesLayer.innerHTML = '';

  document.getElementById('cropModalTitle').textContent =
    mode === 'batch' ? 'Découper les tranches' : 'Recadrer la tranche';
  cropAddBoxBtn.hidden = (mode !== 'batch');
  document.getElementById('cropAutoBtn').hidden = false;

  cropImageEl.onload = () => {
    updateCropGuideOverlay();
    document.getElementById('cropHint').textContent = 'Détection automatique en cours…';
    if(mode === 'batch'){
      runAutoDetect();
    } else {
      runSingleAutoDetect();
    }
  };
  cropImageEl.src = dataUrl;

  openModal('cropModal');
}

// Recadrage auto pour une photo d'un seul livre : cherche le plus large segment
// contrasté (probablement le livre lui-même sur un fond différent), l'utilise
// comme cadre de départ en respectant le ratio du gabarit du rayon sélectionné.
function runSingleAutoDetect(){
  cropBoxes.slice().forEach(b => removeCropBox(b.id));
  const segments = detectSpineBoundaries(cropImageEl);
  const usable = segments.filter(s => s.wPct < 98); // ignore un unique segment = toute l'image (pas de contraste trouvé)
  if(usable.length >= 1){
    const best = usable.reduce((a,b) => (b.wPct > a.wPct ? b : a), usable[0]);
    const pad = best.wPct * 0.06;
    const xPct = Math.max(0, best.xPct - pad);
    const wPct = Math.min(100 - xPct, best.wPct + pad*2);
    const box = ratioBoxFromWidth(xPct, wPct, cropGuideRatio);
    addCropBox(box.xPct, box.yPct, box.wPct, box.hPct);
    document.getElementById('cropHint').textContent =
      "Cadre ajusté automatiquement au gabarit du rayon — affine-le si besoin (glisse un coin), ou relance la détection.";
  } else {
    const box = ratioBoxFromWidth(10, 80, cropGuideRatio);
    addCropBox(box.xPct, box.yPct, box.wPct, box.hPct);
    document.getElementById('cropHint').textContent =
      "Détection automatique peu concluante — ajuste le cadre à la main (coins dorés), le pointillé montre les proportions du rayon.";
  }
}

function addCropBox(xPct, yPct, wPct, hPct){
  const box = { id: uid(), xPct, yPct, wPct, hPct };
  const el = document.createElement('div');
  el.className = 'crop-box';
  ['nw','ne','sw','se'].forEach(pos=>{
    const h = document.createElement('div');
    h.className = 'crop-handle crop-handle-' + pos;
    h.dataset.pos = pos;
    el.appendChild(h);
  });
  if(cropMode === 'batch'){
    const del = document.createElement('button');
    del.type = 'button';
    del.className = 'crop-remove';
    del.textContent = '✕';
    del.addEventListener('pointerdown', e => e.stopPropagation());
    del.addEventListener('click', () => removeCropBox(box.id));
    el.appendChild(del);
  }
  box.el = el;
  cropBoxesLayer.appendChild(el);
  cropBoxes.push(box);
  applyBoxStyle(box);
  makeBoxInteractive(box);
  return box;
}

function removeCropBox(id){
  const idx = cropBoxes.findIndex(b => b.id === id);
  if(idx === -1) return;
  cropBoxes[idx].el.remove();
  cropBoxes.splice(idx, 1);
}

function applyBoxStyle(box){
  box.el.style.left = box.xPct + '%';
  box.el.style.top = box.yPct + '%';
  box.el.style.width = box.wPct + '%';
  box.el.style.height = box.hPct + '%';
}

function makeBoxInteractive(box){
  const el = box.el;
  let mode = null, startX = 0, startY = 0, start = {};

  el.addEventListener('pointerdown', (e)=>{
    if(e.target.classList.contains('crop-remove')) return;
    const pos = e.target.dataset.pos;
    mode = pos ? 'resize-' + pos : 'move';
    el.setPointerCapture(e.pointerId);
    startX = e.clientX; startY = e.clientY;
    start = { xPct: box.xPct, yPct: box.yPct, wPct: box.wPct, hPct: box.hPct };
    e.preventDefault();
    e.stopPropagation();
  });

  el.addEventListener('pointermove', (e)=>{
    if(!mode) return;
    const stageRect = cropStageEl.getBoundingClientRect();
    const dxPct = (e.clientX - startX) / stageRect.width * 100;
    const dyPct = (e.clientY - startY) / stageRect.height * 100;

    if(mode === 'move'){
      box.xPct = clamp(start.xPct + dxPct, 0, 100 - box.wPct);
      box.yPct = clamp(start.yPct + dyPct, 0, 100 - box.hPct);
    } else {
      if(mode.includes('e')){ box.wPct = clamp(start.wPct + dxPct, 4, 100 - box.xPct); }
      if(mode.includes('s')){ box.hPct = clamp(start.hPct + dyPct, 4, 100 - box.yPct); }
      if(mode.includes('w')){
        const newX = clamp(start.xPct + dxPct, 0, start.xPct + start.wPct - 4);
        box.wPct = start.wPct + (start.xPct - newX);
        box.xPct = newX;
      }
      if(mode.includes('n')){
        const newY = clamp(start.yPct + dyPct, 0, start.yPct + start.hPct - 4);
        box.hPct = start.hPct + (start.yPct - newY);
        box.yPct = newY;
      }
    }
    applyBoxStyle(box);
  });

  el.addEventListener('pointerup', ()=>{ mode = null; });
  el.addEventListener('pointercancel', ()=>{ mode = null; });
}

cropAddBoxBtn.addEventListener('click', ()=>{
  // Place la nouvelle tranche juste à droite de la dernière, comme sur une étagère
  const last = cropBoxes[cropBoxes.length - 1];
  const x = last ? clamp(last.xPct + last.wPct + 1, 0, 86) : 4;
  const box = ratioBoxFromWidth(x, 14, cropGuideRatio);
  addCropBox(box.xPct, box.yPct, box.wPct, box.hPct);
});

document.getElementById('cropAutoBtn').addEventListener('click', ()=>{
  if(cropMode === 'batch') runAutoDetect();
  else runSingleAutoDetect();
});

function cropRegionToDataUrl(imgEl, box, maxWidth){
  const nw = imgEl.naturalWidth, nh = imgEl.naturalHeight;
  const sx = box.xPct / 100 * nw;
  const sy = box.yPct / 100 * nh;
  const sw = box.wPct / 100 * nw;
  const sh = box.hPct / 100 * nh;
  const scale = Math.min(1, maxWidth / sw);
  const dw = Math.max(1, Math.round(sw * scale));
  const dh = Math.max(1, Math.round(sh * scale));
  const canvas = document.createElement('canvas');
  canvas.width = dw; canvas.height = dh;
  const ctx = canvas.getContext('2d');
  ctx.drawImage(imgEl, sx, sy, sw, sh, 0, 0, dw, dh);
  return canvas.toDataURL('image/jpeg', 0.82);
}

document.getElementById('cropCancel').addEventListener('click', ()=>{
  closeCropper();
});

document.getElementById('cropConfirm').addEventListener('click', ()=>{
  if(cropBoxes.length === 0){ closeCropper(); return; }

  if(cropMode === 'single'){
    const dataUrl = cropRegionToDataUrl(cropImageEl, cropBoxes[0], 400);
    if(cropTargetField === 'add'){
      pendingSpinePhoto = dataUrl;
      updateAddSpinePreview();
      searchStatus.textContent = 'Photo de tranche ajoutée — elle sera affichée sur l\'étagère.';
    } else if(cropTargetField === 'edit'){
      pendingEditSpinePhoto = dataUrl;
      updateEditSpinePreview();
    }
    closeCropper();
  } else {
    // Ordonne les tranches de gauche à droite, comme elles apparaissent sur l'étagère
    const ordered = cropBoxes.slice().sort((a,b) => a.xPct - b.xPct);
    batchQueue = ordered.map(box => cropRegionToDataUrl(cropImageEl, box, 400));
    batchIndex = 0;
    closeCropper();
    startBatchStep();
  }
});

/* ============ File d'ajout en lot (après découpe multiple) ============ */
function startBatchStep(){
  if(batchIndex >= batchQueue.length){
    searchStatus.textContent = `${batchQueue.length} tranche(s) traitée(s).`;
    batchQueue = [];
    return;
  }
  const progress = document.getElementById('batchProgress');
  progress.hidden = false;
  progress.textContent = `Tranche ${batchIndex + 1} / ${batchQueue.length} — remplis les infos puis valide`;

  addTitle.value = '';
  addVolume.value = '';
  addAuthor.value = '';
  addPublisher.value = '';
  addCoverUrl.value = '';
  pendingSpinePhoto = batchQueue[batchIndex];
  addType.value = lastUsedType || 'manga';
  document.getElementById('addNotOwned').checked = false;
  pendingSeries = '';
  updateAddCoverPreview();
  updateAddSpinePreview();

  openModal('addModal');
  addTitle.focus();
}

document.getElementById('batchPhotoBtn').addEventListener('click', ()=>{
  document.getElementById('batchPhotoInput').click();
});

document.getElementById('batchPhotoInput').addEventListener('change', async (e)=>{
  const file = e.target.files[0];
  if(!file) return;
  try{
    const dataUrl = await fileToDataUrl(file);
    cropGuideRatio = spineRatio('manga'); // rayon le plus courant pour une rangée entière
    cropReturnModal = null; // le mode lot ne part d'aucune modale déjà ouverte
    openCropper(dataUrl, 'batch', null);
  }catch(err){
    searchStatus.textContent = "Impossible d'utiliser cette photo : " + err.message;
  }
  e.target.value = '';
});

/* ============ Onglets ============ */
document.getElementById('tabs').addEventListener('click', (e)=>{
  const btn = e.target.closest('.tab');
  if(!btn) return;
  document.querySelectorAll('.tab').forEach(t=>t.classList.remove('active'));
  btn.classList.add('active');
  activeFilter = btn.dataset.filter;
  render();
});

/* ============ Service worker ============ */
if('serviceWorker' in navigator){
  window.addEventListener('load', ()=>{
    navigator.serviceWorker.register('sw.js').catch(()=>{});
  });
}

/* ============ Clé Google Books (facultative, reste dans ce navigateur) ============ */
const googleKeyInput = document.getElementById('googleKeyInput');
function updateKeyBadge(){
  const badge = document.getElementById('keyBadge');
  const has = !!googleKey();
  badge.textContent = has ? 'enregistrée' : 'aucune';
  badge.classList.toggle('ok', has);
}
googleKeyInput.value = googleKey();
googleKeyInput.addEventListener('change', ()=>{
  try{ localStorage.setItem(GOOGLE_KEY_STORAGE, googleKeyInput.value.trim()); }catch(e){}
  googleBlockedUntil = 0; // on retente Google tout de suite avec la nouvelle clé
  updateKeyBadge();
});
document.getElementById('testKeyBtn').addEventListener('click', async ()=>{
  const result = document.getElementById('keyResult');
  const key = googleKeyInput.value.trim();
  try{ localStorage.setItem(GOOGLE_KEY_STORAGE, key); }catch(e){}
  updateKeyBadge();
  if(!key){ result.textContent = '⚠️ Colle d\'abord ta clé.'; result.className = 'key-result bad'; return; }
  result.textContent = 'Test en cours…'; result.className = 'key-result';
  try{
    const res = await fetch(`https://www.googleapis.com/books/v1/volumes?q=isbn:9782723488525&maxResults=1&key=${encodeURIComponent(key)}`);
    if(res.ok){
      googleBlockedUntil = 0;
      result.textContent = '✅ Clé valide : la recherche Google Books est active.';
      result.className = 'key-result ok';
    } else {
      let msg = 'HTTP ' + res.status;
      try{ msg = ((await res.json()).error.message || msg).replace(/\.+$/, ''); }catch(e){}
      result.textContent = `❌ Clé refusée par Google : ${msg}. Vérifie que « Books API » est bien activée et que la clé est complète.`;
      result.className = 'key-result bad';
    }
  }catch(e){
    result.textContent = '❌ Pas de connexion Internet.';
    result.className = 'key-result bad';
  }
});

/* ============ Recherche dans la collection + état vide ============ */
const collectionFilter = document.getElementById('collectionFilter');
collectionFilter.addEventListener('input', ()=>{
  collectionQuery = collectionFilter.value.trim();
  render();
});
document.getElementById('keyHintBtn').addEventListener('click', ()=>{
  closeModal('addModal');
  document.getElementById('settingsBtn').click();
  setTimeout(()=> document.getElementById('googleKeySection').scrollIntoView({behavior:'smooth', block:'start'}), 250);
});
document.getElementById('emptyScan').addEventListener('click', ()=> document.getElementById('scanBtn').click());
document.getElementById('emptyType').addEventListener('click', ()=>{
  searchInput.focus();
  searchInput.scrollIntoView({behavior:'smooth', block:'center'});
});

/* ============ Démarrage ============ */
// Demande au navigateur de ne pas effacer les données de l'appli en cas de manque de place
if(navigator.storage && navigator.storage.persist) navigator.storage.persist().catch(()=>{});
loadBooks().then(list => { books = list; render(); });
