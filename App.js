import React, { useEffect, useRef, useState, useCallback, useMemo } from 'react';
import {
  View, Text as RNText, TextInput as RNTextInput, FlatList, ScrollView, Image as RNImage, TouchableOpacity, StyleSheet,
  Modal, ActivityIndicator, StatusBar, useWindowDimensions, Alert, Platform, AppState, Linking, Share, PermissionsAndroid, ToastAndroid,
} from 'react-native';
import AsyncStorage from '@react-native-async-storage/async-storage';
import { AudioPro, AudioProContentType, AudioProEventType, AudioProState } from 'react-native-audio-pro';
import * as FileSystem from 'expo-file-system/legacy';
import { SafeAreaProvider, useSafeAreaInsets } from 'react-native-safe-area-context';
import { LinearGradient } from 'expo-linear-gradient';
import { Ionicons } from '@expo/vector-icons';
import * as DocumentPicker from 'expo-document-picker';
import * as Sharing from 'expo-sharing';

// ====== CONFIG ======
// Un seul lien : le tunnel Cloudflare "zenits" tourne sur le PVE ET sur le téléphone (redmi-a2),
// Cloudflare bascule tout seul sur celui qui est allumé.
const ZENITH_SERVER = 'https://musique.zenits.pp.ua';
const ZENITH_BACKUP = ''; // facultatif : 2e adresse, réglable aussi dans Bibliothèque
const OLD_DEFAULT_SERVER = 'http://192.168.0.22:3000'; // ancienne adresse par défaut (remplacée automatiquement)
const CHECK_EVERY_MS = 15000;

// ====== BASCULE PVE / TÉLÉPHONE ======
let activeServer = ZENITH_SERVER;
const cleanUrl = (u) => String(u || '').trim().replace(/\/+$/, '');

// ====== IDENTIFIANTS (saisis dans Bibliothèque, enregistrés sur le téléphone, jamais dans le code) ======
const creds = { key: '', id: '', secret: '' };
let knownOrigins = [ZENITH_SERVER];
const setKnownOrigins = (...urls) => {
  knownOrigins = [ZENITH_SERVER, ...urls.map(cleanUrl)].filter(Boolean);
};
// Les identifiants ne partent que vers TES serveurs, jamais vers YouTube, iTunes, etc.
const isZenithUrl = (url) => {
  const u = String(url || '');
  return [activeServer, ...knownOrigins].some((o) => o && (u === o || u.startsWith(o + '/')));
};
const buildAuthHeaders = (c) => {
  const h = {};
  if (c.key) h['x-zenith-key'] = c.key;
  if (c.id && c.secret) {
    h['CF-Access-Client-Id'] = c.id;
    h['CF-Access-Client-Secret'] = c.secret;
  }
  return h;
};
const authHeaders = (url) => (isZenithUrl(url) ? buildAuthHeaders(creds) : undefined);
// Pochettes et audio : le lecteur ne sait pas toujours envoyer des en-têtes, donc la clé passe aussi dans l'adresse
const withKey = (url) => {
  const u = String(url || '');
  if (!creds.key || !isZenithUrl(u) || /[?&]key=/.test(u)) return u;
  return u + (u.includes('?') ? '&' : '?') + 'key=' + encodeURIComponent(creds.key);
};

// Les titres gardés (likés, playlists, file) contiennent l'adresse d'un serveur : on la remplace par celle qui répond
const rebase = (url) => {
  const s = String(url || '');
  if (!/^https?:\/\/[^/]+\/(stream|cover|preview)\//i.test(s)) return s;
  return withKey(s.replace(/^https?:\/\/[^/]+/i, activeServer));
};

const isAlive = async (url) => {
  try {
    const r = await fetchT(`${url}/health`, undefined, 2000);
    const j = await r.json();
    return r.ok && j.status === 'ok';
  } catch (e) {
    return false;
  }
};

// Le PVE est prioritaire ; le téléphone ne sert que s'il ne répond pas
async function findServer(primary, backup) {
  const main = cleanUrl(primary) || ZENITH_SERVER;
  const second = cleanUrl(backup);
  if (!second) return main;
  if (await isAlive(main)) return main;
  if (await isAlive(second)) return second;
  return main;
}

const MUSIC_FOLDER = 'Musique';
const LOCAL_DIR = (FileSystem.documentDirectory || '') + MUSIC_FOLDER + '/';
const BACKUP_NAME = 'zenith-sauvegarde.json';
const APP_VERSION = 'v5.8';

// ====== ADAPTATION ÉCRAN ======
// Limite l'agrandissement du texte (réglage "taille de police" du téléphone) pour ne pas casser la mise en page
const MAX_FONT_SCALE = 1.2;
const Text = (props) => <RNText maxFontSizeMultiplier={MAX_FONT_SCALE} {...props} />;
const TextInput = (props) => <RNTextInput maxFontSizeMultiplier={MAX_FONT_SCALE} {...props} />;

const imgSource = (source) => {
  const uri = rebase(source.uri);
  const ah = authHeaders(uri);
  return ah ? { ...source, uri, headers: { ...ah, ...(source.headers || {}) } } : { ...source, uri };
};
const Image = ({ source, ...props }) => (
  <RNImage {...props} source={source && source.uri ? imgSource(source) : source} />
);

// ====== THÈME ======
const GREEN = '#1ED760';
const BLUE = '#4c8dff';
const BG = '#121212';
const CARD = '#181818';
const CARD2 = '#2A2A2A';
const MUTED = '#B3B3B3';

const BROWSE = [
  { label: 'Rap FR', query: 'rap français', color: '#E8115B', icon: 'mic' },
  { label: 'Pop', query: 'pop', color: '#1E3264', icon: 'sparkles' },
  { label: 'Variété française', query: 'variété française', color: '#8D67AB', icon: 'musical-notes' },
  { label: 'Afro', query: 'afrobeats', color: '#E8630A', icon: 'sunny' },
  { label: 'Chill', query: 'chill', color: '#148A08', icon: 'leaf' },
  { label: 'Dance', query: 'dance', color: '#7358FF', icon: 'flash' },
  { label: 'Rock', query: 'rock', color: '#BA5D07', icon: 'flame' },
  { label: 'R&B', query: 'r&b', color: '#503750', icon: 'heart' },
];

const LIKED_COLORS = ['#4527a0', '#8e6cff'];
const PL_COLORS = [['#7c4dff', '#311b92'], ['#26c6da', '#006064'], ['#ff7a45', '#b83200'], ['#ec407a', '#880e4f'], ['#66bb6a', '#1b5e20']];

// ====== UTILITAIRES RÉSEAU ======
const WEB_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0 Safari/537.36';

const fetchT = (url, opts, ms = 20000) => {
  const c = new AbortController();
  const t = setTimeout(() => c.abort(), ms);
  const o = { ...(opts || {}) };
  const ah = authHeaders(url);
  if (ah) o.headers = { ...ah, ...(o.headers || {}) };
  return fetch(url, { ...o, signal: c.signal }).finally(() => clearTimeout(t));
};

const safeName = (s) => String(s || '').replace(/[\\/:*?"<>|]/g, '').replace(/\s+/g, ' ').trim().slice(0, 120);
const safeParse = (v, fb) => { try { return v ? JSON.parse(v) : fb; } catch (e) { return fb; } };
const asText = (v) => (Array.isArray(v) ? v.join(', ') : v || '');

const norm = (str) => {
  let s = String(str || '');
  try { s = s.normalize('NFD').replace(/[\u0300-\u036f]/g, ''); } catch (e) {}
  return s.toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
};

const fmtTime = (sec) => {
  const s = Math.max(0, Math.floor(Number(sec) || 0));
  const m = Math.floor(s / 60);
  const r = s % 60;
  return `${m}:${r < 10 ? '0' : ''}${r}`;
};

const fmtDuration = (sec) => {
  const s = Math.max(0, Math.round(Number(sec) || 0));
  if (s < 60) return `${s} s`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m} min`;
  const h = Math.floor(m / 60);
  return `${h} h ${String(m % 60).padStart(2, '0')}`;
};

const dayKey = (d) => {
  const x = d || new Date();
  return `${x.getFullYear()}-${String(x.getMonth() + 1).padStart(2, '0')}-${String(x.getDate()).padStart(2, '0')}`;
};

// Version allégée d'un titre pour la sauvegarde de la lecture en cours
const slimTrack = (t) => ({
  id: t.id,
  name: t.name,
  artist_name: t.artist_name,
  album_name: t.album_name,
  image: t.image,
  audio: t.audio,
  previewUrl: t.previewUrl,
  audiodownload: t.audiodownload,
  duration: t.duration,
  source: t.source,
  videoId: t.videoId,
  queued: t.queued,
});

const hasSrc = (t) => !!(t && (t.audio || t.previewUrl || t.audiodownload));

// Cache : la normalisation de texte est coûteuse et appelée pour chaque ligne à chaque rendu
let keyCache = {};
let keyCacheSize = 0;
const trackKey = (t) => {
  const rawN = (t && (t.name || t.title)) || '';
  const rawA = (t && (t.artist_name || t.artist)) || '';
  const ck = rawN + '\u0001' + rawA;
  const hit = keyCache[ck];
  if (hit !== undefined) return hit;
  const n = norm(rawN);
  const r = n ? n + '|' + norm(rawA) : '';
  if (keyCacheSize > 6000) { keyCache = {}; keyCacheSize = 0; }
  keyCache[ck] = r;
  keyCacheSize += 1;
  return r;
};

// ====== SERVEUR ZENITH ======
const normalizeServerTrack = (t, baseUrl) => {
  const srv = String(baseUrl || ZENITH_SERVER).replace(/\/+$/, '');
  const id = String(t.id || '');
  const swap = (u) => String(u || '').replace(/^https?:\/\/[^/]+(?=\/(stream|cover|preview)\/)/i, srv);
  const rawAudio = t.audio ? swap(t.audio) : (id ? `${srv}/stream/${id.replace(/^srv_/, '')}` : '');
  return {
    ...t,
    id: id || ('srv_' + Math.random().toString(36).slice(2)),
    source: 'server',
    name: t.name || 'Sans titre',
    artist_name: t.artist_name || 'Artiste inconnu',
    album_name: t.album_name || 'Serveur Zenith',
    image: swap(t.image),
    audio: rawAudio,
    audiodownload: t.audiodownload || rawAudio,
    audiodownload_allowed: true,
    duration: Number(t.duration) || 0,
    size: Number(t.size) || 0,
  };
};

async function fetchZenithTracks(baseUrl) {
  const srv = String(baseUrl || ZENITH_SERVER).replace(/\/+$/, '');
  const res = await fetchT(`${srv}/tracks`, undefined, 12000);
  if (!res.ok) throw new Error(`Serveur Zenith inaccessible (${res.status})`);
  const json = await res.json();
  const list = Array.isArray(json) ? json : (json.tracks || json.results || []);
  return list.map((t) => normalizeServerTrack(t, srv));
}

async function fetchZenithAlbums(baseUrl) {
  const srv = String(baseUrl || ZENITH_SERVER).replace(/\/+$/, '');
  const res = await fetchT(`${srv}/albums`, undefined, 12000);
  if (!res.ok) throw new Error(`Albums serveur inaccessibles (${res.status})`);
  const json = await res.json();
  const list = Array.isArray(json) ? json : (json.albums || []);
  return list.map((a) => ({
    ...a,
    tracks: (a.tracks || []).map((t) => normalizeServerTrack(t, srv)),
  }));
}

async function searchZenithWeb(baseUrl, q) {
  const srv = String(baseUrl || ZENITH_SERVER).replace(/\/+$/, '');
  const res = await fetchT(`${srv}/search?q=${encodeURIComponent(q)}`, undefined, 45000);
  const data = await res.json().catch(() => ({}));
  if (!res.ok || data.error) throw new Error(data.error || `Erreur recherche (${res.status})`);
  return Array.isArray(data.results) ? data.results : [];
}

async function resolveYouTubeVideoId(track) {
  if (track && track.videoId) {
    const clean = String(track.videoId).replace(/[^A-Za-z0-9_-]/g, '');
    if (clean.length === 11) return clean;
  }
  const rawId = String((track && track.id) || '');
  const ytMatch = rawId.match(/(?:v=|youtu\.be\/)([A-Za-z0-9_-]{11})/) || (/^[A-Za-z0-9_-]{11}$/.test(rawId) ? [null, rawId] : null);
  if (ytMatch && ytMatch[1]) return ytMatch[1];

  const artist = track && track.artist_name && track.artist_name !== 'Artiste inconnu' ? track.artist_name : '';
  const q = encodeURIComponent(`${artist} ${(track && track.name) || ''}`.trim());
  if (!q) return '';

  try {
    const resp = await fetchT(`https://www.youtube.com/results?search_query=${q}&hl=fr`, {
      headers: { 'User-Agent': WEB_UA, 'Accept-Language': 'fr-FR,fr;q=0.9' },
    }, 12000);
    const html = await resp.text();
    const m = html.match(/"videoId":"([A-Za-z0-9_-]{11})"/);
    if (m && m[1]) return m[1];
  } catch (e) {}

  return '';
}

async function requestServerDownload(baseUrl, track) {
  const srv = String(baseUrl || ZENITH_SERVER).replace(/\/+$/, '');
  const artist = track.artist_name && track.artist_name !== 'Artiste inconnu' ? track.artist_name : '';
  const rawTitle = track.name || track.title || 'Titre';
  const title = safeName(rawTitle);
  const album = safeName(track.album_name || track.album || 'Serveur Zenith');
  // Titres du catalogue (iTunes) : c'est le serveur qui choisit la bonne vidéo grâce à la durée
  const isCatalog = track.source === 'itunes';
  const videoId = isCatalog ? '' : await resolveYouTubeVideoId(track);
  const previewOnly = track.source === 'youtube' || track.source === 'itunes';
  const directAudio = previewOnly ? '' : (track.audiodownload || track.audio || '');

  if (!videoId && !directAudio && !isCatalog) {
    throw new Error('Aucune source audio ou vidéo trouvée pour ce titre');
  }

  const res = await fetchT(`${srv}/download`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      videoId: videoId || '',
      title,
      artist,
      album,
      audioUrl: directAudio,
      duration: Number(track.duration) || 0,
      trackNumber: Number(track.trackNumber) || 0,
      cover: track.image || '',
      verified: isCatalog,
    }),
  }, 180000);

  const data = await res.json().catch(() => ({}));
  if (!res.ok || data.ok === false || data.error) {
    throw new Error(data.error || `Erreur serveur (${res.status})`);
  }
  return data;
}

// ====== ITUNES (artistes, albums, titres : métadonnées + aperçus 30 s) ======
const itunesJson = async (url) => {
  const r = await fetchT(url, undefined, 15000);
  if (!r.ok) throw new Error(`Erreur catalogue (${r.status})`);
  return r.json();
};

const upArt = (u) => String(u || '').replace(/\d+x\d+bb\.(jpg|png)$/, '300x300bb.$1');

const itunesAlbum = (x) => ({
  id: String(x.collectionId),
  name: x.collectionName || 'Album',
  artist_name: x.artistName || '',
  image: upArt(x.artworkUrl100),
  trackCount: x.trackCount || 0,
  year: String(x.releaseDate || '').slice(0, 4),
});

const itunesTrack = (t) => ({
  id: 'it_' + t.trackId,
  source: 'itunes',
  name: t.trackName || 'Titre',
  artist_name: t.artistName || '',
  album_name: t.collectionName || '',
  image: upArt(t.artworkUrl100),
  audio: t.previewUrl || '',
  duration: Math.round((Number(t.trackTimeMillis) || 0) / 1000),
  trackNumber: t.trackNumber || 0,
});

async function searchItunes(q) {
  const term = encodeURIComponent(q);
  const [a, b] = await Promise.all([
    itunesJson(`https://itunes.apple.com/search?term=${term}&media=music&entity=musicArtist&limit=4&country=FR`),
    itunesJson(`https://itunes.apple.com/search?term=${term}&media=music&entity=album&limit=8&country=FR`),
  ]);
  return {
    artists: (a.results || [])
      .filter((x) => x.artistId)
      .map((x) => ({ id: String(x.artistId), name: x.artistName || 'Artiste', genre: x.primaryGenreName || '' })),
    albums: (b.results || []).filter((x) => x.collectionId).map(itunesAlbum),
  };
}

const canDownload = (t) => !!t && t.source !== 'server' && t.source !== 'local';

// ====== RADIO MAGIQUE : même genre musical, avec de petites dérives ======
const RADIO_AHEAD = 2; // nombre de titres préparés (téléchargés) à l'avance
const RADIO_BAD = /karaoke|karaok|tribute|instrumental|made famous|originally performed|cover version|8-bit|lullaby/i;
// Genres voisins (noms iTunes en anglais) : la radio peut y dériver de temps en temps
const GENRE_NEIGHBORS = {
  'pop': ['Dance', 'Rock', 'R&B/Soul', 'Alternative', 'Singer/Songwriter'],
  'french pop': ['Pop', 'Alternative', 'Singer/Songwriter'],
  'hip-hop/rap': ['R&B/Soul', 'Alternative', 'Pop'],
  'r&b/soul': ['Hip-Hop/Rap', 'Pop', 'Soul'],
  'rock': ['Alternative', 'Hard Rock', 'Pop', 'Indie Rock'],
  'alternative': ['Rock', 'Indie Rock', 'Pop', 'Electronic'],
  'indie rock': ['Alternative', 'Rock', 'Indie Pop'],
  'hard rock': ['Rock', 'Metal'],
  'metal': ['Hard Rock', 'Rock'],
  'dance': ['Electronic', 'House', 'Pop'],
  'electronic': ['Dance', 'House', 'Techno', 'Alternative'],
  'house': ['Dance', 'Electronic', 'Techno'],
  'techno': ['House', 'Electronic'],
  'reggae': ['Dancehall', 'R&B/Soul'],
  'dancehall': ['Reggae', 'Hip-Hop/Rap'],
  'country': ['Singer/Songwriter', 'Rock', 'Pop'],
  'singer/songwriter': ['Pop', 'Alternative', 'Country'],
  'jazz': ['Blues', 'Soul', 'Vocal Jazz'],
  'blues': ['Jazz', 'Rock', 'Soul'],
  'soul': ['R&B/Soul', 'Jazz', 'Pop'],
  'latin': ['Pop', 'Reggae', 'Dance'],
  'k-pop': ['Pop', 'Dance', 'Hip-Hop/Rap'],
};
const RADIO_WORDS = ['hits', 'best', 'love', 'night', 'new', 'classic', 'summer', 'dream', 'fire', 'life', 'party', 'feel', 'time', 'heart', 'dance', 'city', 'real', 'gold'];

const sameArtist = (a, b) => {
  const x = norm(a); const y = norm(b);
  return !!x && !!y && (x === y || x.includes(y) || y.includes(x));
};

// Retrouve le genre musical d'un titre grâce au catalogue iTunes
async function detectGenre(t) {
  const id = String((t && t.id) || '');
  if (/^it_\d+$/.test(id)) {
    try {
      const j = await itunesJson(`https://itunes.apple.com/lookup?id=${id.slice(3)}&country=FR&lang=en_us`);
      const r = (j.results || []).find((x) => x.primaryGenreName);
      if (r) return r.primaryGenreName;
    } catch (e) {}
  }
  const artist = (t && (t.artist_name || t.artist)) || '';
  const name = (t && (t.name || t.title)) || '';
  const tries = [`${artist} ${name}`.trim(), artist.trim()].filter(Boolean);
  for (const term of tries) {
    try {
      const j = await itunesJson(`https://itunes.apple.com/search?term=${encodeURIComponent(term)}&media=music&entity=song&limit=15&country=FR&lang=en_us`);
      const rs = (j.results || []).filter((x) => x.primaryGenreName);
      const hit = rs.find((x) => artist && sameArtist(x.artistName, artist)) || (!artist ? rs[0] : null);
      if (hit) return hit.primaryGenreName;
    } catch (e) {}
  }
  return '';
}

// Récupère un lot de titres d'un genre (plusieurs recherches différentes pour varier à chaque fois)
async function fetchGenrePool(genre) {
  const words = shuffleArrayLite(RADIO_WORDS).slice(0, 3);
  const terms = [genre, ...words.map((w) => `${genre} ${w}`)];
  const lots = await Promise.all(
    terms.map((term) =>
      itunesJson(`https://itunes.apple.com/search?term=${encodeURIComponent(term)}&media=music&entity=song&limit=200&country=FR&lang=en_us`)
        .then((j) => j.results || [])
        .catch(() => [])
    )
  );
  const g = genre.toLowerCase();
  const seen = {};
  const out = [];
  lots.forEach((lot) => {
    lot.forEach((x) => {
      if (!x || x.kind !== 'song' || !x.trackId || !x.previewUrl) return;
      if (String(x.primaryGenreName || '').toLowerCase() !== g) return;
      if (RADIO_BAD.test(x.trackName || '') || RADIO_BAD.test(x.collectionName || '')) return;
      const t = itunesTrack(x);
      const k = trackKey(t);
      if (!k || seen[k]) return;
      seen[k] = true;
      out.push(t);
    });
  });
  return out;
}
function shuffleArrayLite(arr) {
  const a = [...arr];
  for (let k = a.length - 1; k > 0; k--) {
    const j = Math.floor(Math.random() * (k + 1));
    [a[k], a[j]] = [a[j], a[k]];
  }
  return a;
}

// ====== MOTEUR AUDIO ======
const ctrl = { cur: null };
const ST = (k) => (AudioProState && AudioProState[k]) || k;
try {
  AudioPro.configure({
    contentType: AudioProContentType.MUSIC,
    showNextPrevControls: true,
    showSkipControls: false,
    progressIntervalMs: 500,
  });
  AudioPro.addEventListener((e) => {
    const c = ctrl.cur;
    if (!c) return;
    switch (e.type) {
      case AudioProEventType.PROGRESS: c.onProgress(e.payload || {}); break;
      case AudioProEventType.STATE_CHANGED: c.onState(e.payload || {}); break;
      case AudioProEventType.TRACK_ENDED: c.onEnd(); break;
      case AudioProEventType.REMOTE_NEXT: c.onNext(); break;
      case AudioProEventType.REMOTE_PREV: c.onPrev(); break;
      case AudioProEventType.PLAYBACK_ERROR: c.onError(e.payload || {}); break;
      default: break;
    }
  });
} catch (err) {}

const ART_PATH = (FileSystem.cacheDirectory || '') + 'zenith-art.png';
const ART_B64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==';
const ensureArt = async () => {
  try {
    const i = await FileSystem.getInfoAsync(ART_PATH);
    if (!i.exists) await FileSystem.writeAsStringAsync(ART_PATH, ART_B64, { encoding: 'base64' });
  } catch (e) {}
};
ensureArt();

const engine = {
  load: (track, src, startMs) => {
    const opts = { autoPlay: true };
    if (startMs > 0) opts.startTimeMs = startMs;
    const playUrl = rebase(src.uri);
    const ah = authHeaders(playUrl);
    if (src.headers || ah) opts.headers = { ...(ah || {}), ...(src.headers || {}) };
    AudioPro.play(
      {
        id: String(track.id),
        url: playUrl,
        title: track.name || 'Titre',
        artist: track.artist_name || 'Artiste',
        album: track.album_name || 'Album',
        artwork: /^https?:\/\//i.test(track.image || '') ? rebase(track.image) : ART_PATH,
      },
      opts,
    );
  },
  play: () => AudioPro.resume(),
  pause: () => AudioPro.pause(),
  seekTo: (sec) => AudioPro.seekTo(Math.max(0, Math.round(sec * 1000))),
};

const shuffleArray = (arr) => {
  const a = [...arr];
  for (let k = a.length - 1; k > 0; k--) {
    const j = Math.floor(Math.random() * (k + 1));
    [a[k], a[j]] = [a[j], a[k]];
  }
  return a;
};

// Mélange reproductible (pour que les mixes ne bougent pas à chaque lecture)
const seededShuffle = (arr, seed) => {
  const a = [...arr];
  let s = (seed >>> 0) || 1;
  const rnd = () => {
    s = (s * 1664525 + 1013904223) >>> 0;
    return s / 4294967296;
  };
  for (let k = a.length - 1; k > 0; k--) {
    const j = Math.floor(rnd() * (k + 1));
    [a[k], a[j]] = [a[j], a[k]];
  }
  return a;
};

const prunePlays = (m) => {
  const keys = Object.keys(m);
  if (keys.length <= 250) return m;
  const top = keys.sort((x, y) => (m[y].c - m[x].c) || (m[y].last - m[x].last)).slice(0, 200);
  const out = {};
  top.forEach((k) => { out[k] = m[k]; });
  return out;
};

// ====== APPLICATION ======
export default function App() {
  return (
    <SafeAreaProvider>
      <ZenithApp />
    </SafeAreaProvider>
  );
}

function ZenithApp() {
  // Dimensions réelles du téléphone et zones système (encoche, barre d'état, boutons Android)
  const insets = useSafeAreaInsets();
  const { width, height } = useWindowDimensions();
  const compact = width < 360;
  const albumColumns = width >= 900 ? 4 : width >= 600 ? 3 : 2;
  const albumCardWidth = Math.floor((width - insets.left - insets.right - 28 - 12 * (albumColumns - 1)) / albumColumns);
  const bigArtSize = Math.round(Math.max(140, Math.min(width - 64, height * 0.4, 380)));
  const coverSize = compact ? { width: 40, height: 40 } : null;
  const headerCover = compact ? { width: 72, height: 72 } : null;
  const rowTight = compact ? { padding: 6 } : null;
  const iconTight = compact ? { padding: 4 } : null;

  const [tab, setTab] = useState('home'); // 'home' | 'search' | 'albums' | 'library'
  const [mainUrl, setMainUrl] = useState(ZENITH_SERVER); // adresse du PVE
  const [backupUrl, setBackupUrl] = useState(ZENITH_BACKUP); // adresse du téléphone
  const [serverUrl, setServerUrl] = useState(ZENITH_SERVER); // serveur réellement utilisé
  const addrRef = useRef({ main: ZENITH_SERVER, backup: ZENITH_BACKUP });
  const retryRef = useRef(0);
  const [keyIn, setKeyIn] = useState('');
  const [cfIdIn, setCfIdIn] = useState('');
  const [cfSecretIn, setCfSecretIn] = useState('');
  const [credsOk, setCredsOk] = useState(true);
  const [testMsg, setTestMsg] = useState('');
  const [testing, setTesting] = useState(false);
  const [serverTracks, setServerTracks] = useState([]);
  const [albums, setAlbums] = useState([]);
  const [selectedAlbum, setSelectedAlbum] = useState(null);
  const [loadingServer, setLoadingServer] = useState(false);

  // Recherche (Serveur + Internet + catalogue artistes/albums)
  const [searchQuery, setSearchQuery] = useState('');
  const [webResults, setWebResults] = useState([]);
  const [searchingWeb, setSearchingWeb] = useState(false);
  const [searchError, setSearchError] = useState('');
  const [downloadingIds, setDownloadingIds] = useState({});
  const [batchStatus, setBatchStatus] = useState('');
  const [isBatchDownloading, setIsBatchDownloading] = useState(false);
  const [itunesArtists, setItunesArtists] = useState([]);
  const [itunesAlbums, setItunesAlbums] = useState([]);
  const [artistView, setArtistView] = useState(null); // { artist, albums, tracks, loading, error }
  const [albumView, setAlbumView] = useState(null); // { album, tracks, loading, error }

  // Favoris, Playlists & Lecture
  const [favorites, setFavorites] = useState([]);
  const [plays, setPlays] = useState({});
  const [playlists, setPlaylists] = useState([]);
  const [selectedPlaylistId, setSelectedPlaylistId] = useState(null);
  const [listView, setListView] = useState(null); // { type: 'liked' } ou { type: 'mix', title, tracks, colors }
  const [pickTrack, setPickTrack] = useState(null);
  const [pendingTrack, setPendingTrack] = useState(null);
  const [createPlVisible, setCreatePlVisible] = useState(false);
  const [newPlName, setNewPlName] = useState('');
  const [mixSeed, setMixSeed] = useState(() => Date.now() % 2147483647);
  const [queue, setQueue] = useState([]);
  const [currentIndex, setCurrentIndex] = useState(-1);
  const [isPlaying, setIsPlaying] = useState(false);
  const seekWidth = useRef(0);
  const [positionSec, setPositionSec] = useState(0);
  const [durationSec, setDurationSec] = useState(0);
  const [playerModalVisible, setPlayerModalVisible] = useState(false);

  // Radio magique
  const [radioOn, setRadioOn] = useState(false);
  const [radioGenre, setRadioGenre] = useState('');
  const [radioStatus, setRadioStatus] = useState('');
  const radioOnRef = useRef(false);
  const radioGenreRef = useRef('');
  const radioPoolRef = useRef({});
  const radioPlayedRef = useRef(new Set());
  const radioRecentRef = useRef([]);
  const radioWaitRef = useRef(false);
  const radioBusyRef = useRef(false);
  const radioFillRef = useRef(null);

  const currentTrack = currentIndex >= 0 && queue[currentIndex] ? queue[currentIndex] : null;
  const currentTrackRef = useRef(null);
  currentTrackRef.current = currentTrack;

  // Statistiques d'écoute (temps réellement écouté)
  const [listen, setListen] = useState({ total: 0, days: {}, artists: {} });
  const listenRef = useRef({ total: 0, days: {}, artists: {} });
  const listenLoadedRef = useRef(false);
  const listenPendingRef = useRef(0);
  const lastPosRef = useRef(-1);

  // Reprise de la lecture : on mémorise la file, le titre en cours et la position
  const queueRef = useRef([]);
  const indexRef = useRef(-1);
  const posRef = useRef(0);
  const lastSaveRef = useRef(0);
  const needsLoadRef = useRef(false);
  queueRef.current = queue;
  indexRef.current = currentIndex;

  const saveLast = useCallback(() => {
    const q = queueRef.current;
    const idx = indexRef.current;
    if (!q.length || idx < 0 || !q[idx]) return;
    let start = 0;
    let list = q;
    if (q.length > 200) {
      start = Math.max(0, idx - 20);
      list = q.slice(start, start + 200);
    }
    const payload = { queue: list.map(slimTrack), index: idx - start, position: posRef.current };
    AsyncStorage.setItem('zenith_last', JSON.stringify(payload)).catch(() => {});
  }, []);

  const flushListen = useCallback(() => {
    if (!listenLoadedRef.current) return;
    const L = listenRef.current;
    const dayKeys = Object.keys(L.days).sort();
    if (dayKeys.length > 400) dayKeys.slice(0, dayKeys.length - 400).forEach((k) => { delete L.days[k]; });
    const artistKeys = Object.keys(L.artists);
    if (artistKeys.length > 200) {
      const keep = artistKeys.sort((x, y) => L.artists[y] - L.artists[x]).slice(0, 150);
      const next = {};
      keep.forEach((k) => { next[k] = L.artists[k]; });
      L.artists = next;
    }
    const snap = { total: L.total, days: { ...L.days }, artists: { ...L.artists } };
    listenPendingRef.current = 0;
    setListen(snap);
    AsyncStorage.setItem('zenith_listen', JSON.stringify(snap)).catch(() => {});
  }, []);

  const addListen = useCallback((sec) => {
    if (!listenLoadedRef.current || !(sec > 0)) return;
    const L = listenRef.current;
    const dk = dayKey();
    L.total += sec;
    L.days[dk] = (L.days[dk] || 0) + sec;
    const t = currentTrackRef.current;
    const a = t && t.artist_name;
    if (a && a !== 'Artiste inconnu') L.artists[a] = (L.artists[a] || 0) + sec;
    listenPendingRef.current += sec;
    if (listenPendingRef.current >= 15) flushListen();
  }, [flushListen]);
  const activePlaylist = useMemo(
    () => playlists.find((p) => p.id === selectedPlaylistId) || null,
    [playlists, selectedPlaylistId]
  );

  const serverIndex = useMemo(() => {
    const m = {};
    serverTracks.forEach((t) => {
      const k = trackKey(t);
      if (k && !m[k]) m[k] = t;
    });
    return m;
  }, [serverTracks]);

  const serverIndexRef = useRef({});
  serverIndexRef.current = serverIndex;
  const serverUrlRef = useRef(ZENITH_SERVER);
  serverUrlRef.current = serverUrl;

  const resolvePlayable = useCallback((x) => {
    if (!x) return x;
    if (x.serverTrack) return normalizeServerTrack(x.serverTrack, serverUrl);
    if (x.source !== 'server') {
      const k = trackKey(x);
      if (k && serverIndex[k]) return serverIndex[k];
    }
    return hasSrc(x) ? { ...x, audio: x.audio || x.previewUrl || x.audiodownload } : x;
  }, [serverIndex, serverUrl]);

  // Cherche le serveur qui répond ; renvoie son adresse
  const switchServer = useCallback(async () => {
    const found = await findServer(addrRef.current.main, addrRef.current.backup);
    const changed = found !== activeServer;
    activeServer = found;
    serverUrlRef.current = found;
    setServerUrl(found);
    return { url: found, changed };
  }, []);

  const loadServerData = useCallback(async () => {
    if (!creds.key) {
      setCredsOk(false);
      if (Platform.OS === 'android') ToastAndroid.show('Identifiants manquants (Bibliothèque)', ToastAndroid.LONG);
      return;
    }
    setCredsOk(true);
    setLoadingServer(true);
    try {
      const { url: base } = await switchServer();
      const [trks, albs] = await Promise.all([
        fetchZenithTracks(base),
        fetchZenithAlbums(base).catch(() => []),
      ]);
      setServerTracks(trks);
      setAlbums(albs);
      // Cache local : au prochain lancement, la liste s'affiche tout de suite
      AsyncStorage.setItem('zenith_cache_tracks', JSON.stringify(trks)).catch(() => {});
      try {
        const albStr = JSON.stringify(albs);
        if (albStr.length < 1500000) AsyncStorage.setItem('zenith_cache_albums', albStr).catch(() => {});
      } catch (e) {}
    } catch (e) {
      console.log('Erreur chargement serveur:', e.message || e);
    } finally {
      setLoadingServer(false);
    }
  }, [switchServer]);

  // Surveille les serveurs quand l'appli est ouverte, et recharge la liste après une bascule
  useEffect(() => {
    const check = async () => {
      if (!listenLoadedRef.current) return;
      const { url, changed } = await switchServer();
      if (changed) {
        if (Platform.OS === 'android') {
          const onBackup = url === cleanUrl(addrRef.current.backup);
          ToastAndroid.show(onBackup ? 'Serveur : téléphone' : 'Serveur : Proxmox', ToastAndroid.SHORT);
        }
        loadServerData();
      }
    };
    const timer = setInterval(check, CHECK_EVERY_MS);
    const sub = AppState.addEventListener('change', (st) => { if (st === 'active') check(); });
    return () => {
      clearInterval(timer);
      if (sub && sub.remove) sub.remove();
    };
  }, [switchServer, loadServerData]);

  useEffect(() => {
    (async () => {
      const kv = await AsyncStorage.multiGet([
        'zenith_favs', 'zenith_plays', 'zenith_playlists', 'zenith_srv', 'zenith_srv2',
        'zenith_listen', 'zenith_cache_tracks', 'zenith_cache_albums', 'zenith_last',
        'zenith_key', 'zenith_cfid', 'zenith_cfsecret',
      ]);
      const get = (k) => {
        const row = kv.find((x) => x[0] === k);
        return row ? row[1] : null;
      };
      const savedFavs = safeParse(get('zenith_favs'), []);
      const savedPlays = safeParse(get('zenith_plays'), {});
      const savedPls = safeParse(get('zenith_playlists'), []);
      const rawSrv = cleanUrl(get('zenith_srv'));
      const savedSrv = (!rawSrv || rawSrv === OLD_DEFAULT_SERVER) ? ZENITH_SERVER : rawSrv;
      const savedBackup = get('zenith_srv2') || ZENITH_BACKUP;
      addrRef.current = { main: savedSrv, backup: savedBackup };
      setKnownOrigins(savedSrv, savedBackup);
      creds.key = (get('zenith_key') || '').trim();
      creds.id = (get('zenith_cfid') || '').trim();
      creds.secret = (get('zenith_cfsecret') || '').trim();
      setKeyIn(creds.key);
      setCfIdIn(creds.id);
      setCfSecretIn(creds.secret);
      setCredsOk(!!creds.key);
      setMainUrl(savedSrv);
      setBackupUrl(savedBackup);
      const cachedTracks = safeParse(get('zenith_cache_tracks'), []);
      const cachedAlbums = safeParse(get('zenith_cache_albums'), []);
      setFavorites(savedFavs);
      setPlays(savedPlays);
      setPlaylists(savedPls);
      // Affichage immédiat depuis le cache pendant que le serveur répond
      if (Array.isArray(cachedTracks) && cachedTracks.length) setServerTracks(cachedTracks);
      if (Array.isArray(cachedAlbums) && cachedAlbums.length) setAlbums(cachedAlbums);

      // Reprise de la dernière lecture (en pause, à la position où tu t'étais arrêté)
      const last = safeParse(get('zenith_last'), null);
      if (last && Array.isArray(last.queue) && last.queue.length && typeof last.index === 'number' && last.queue[last.index]) {
        const lastPos = Number(last.position) || 0;
        setQueue(last.queue);
        setCurrentIndex(last.index);
        setPositionSec(Math.floor(lastPos));
        setDurationSec(Number(last.queue[last.index].duration) || 0);
        posRef.current = lastPos;
        needsLoadRef.current = true;
      }
      const savedListen = safeParse(get('zenith_listen'), null);
      const L0 = savedListen && typeof savedListen === 'object'
        ? { total: Number(savedListen.total) || 0, days: savedListen.days || {}, artists: savedListen.artists || {} }
        : { total: 0, days: {}, artists: {} };
      listenRef.current = L0;
      listenLoadedRef.current = true;
      setListen({ total: L0.total, days: { ...L0.days }, artists: { ...L0.artists } });
      await loadServerData();
    })();
  }, []);

  const stopRadio = useCallback((removeUpcoming) => {
    radioOnRef.current = false;
    radioWaitRef.current = false;
    setRadioOn(false);
    setRadioGenre('');
    setRadioStatus('');
    if (removeUpcoming) {
      const q = queueRef.current;
      const idx = indexRef.current;
      const next = q.filter((t, j) => j <= idx || !t.radio);
      if (next.length !== q.length) {
        queueRef.current = next;
        setQueue(next);
      }
    }
  }, []);

  // Titres ajoutés à la file d'attente et pas encore joués (placés juste après le titre en cours)
  const pendingQueued = () => {
    const q = queueRef.current;
    const out = [];
    for (let j = indexRef.current + 1; indexRef.current >= 0 && j < q.length && q[j].queued; j++) out.push(q[j]);
    return out;
  };

  const playTrack = useCallback((track, customQueue, idx, keepRadio) => {
    if (!track) return;
    const resolved = resolvePlayable(track);
    const srcUri = resolved.audio || resolved.previewUrl || resolved.audiodownload;
    if (!srcUri) {
      Alert.alert('Lecture impossible', 'Aucun flux audio disponible pour ce titre.');
      return;
    }
    // Lancer autre chose que la file en cours arrête la radio
    if (!keepRadio && customQueue !== queueRef.current) stopRadio(false);
    radioWaitRef.current = false;
    const nextQueue = Array.isArray(customQueue) && customQueue.length > 0 ? customQueue : [resolved];
    const targetIdx = typeof idx === 'number' && idx >= 0 ? idx : Math.max(0, nextQueue.findIndex((x) => x.id === track.id));
    let finalQueue = nextQueue.slice();
    // Le titre qui démarre n'est plus « en attente »
    if (finalQueue[targetIdx] && finalQueue[targetIdx].queued) {
      finalQueue[targetIdx] = { ...finalQueue[targetIdx], queued: false };
    }
    // Nouvelle liste lancée : la file d'attente est conservée et passera juste après
    if (customQueue !== queueRef.current) finalQueue.splice(targetIdx + 1, 0, ...pendingQueued());
    queueRef.current = finalQueue;
    indexRef.current = targetIdx;
    setQueue(finalQueue);
    setCurrentIndex(targetIdx);
    setPositionSec(0);
    lastPosRef.current = -1;
    posRef.current = 0;
    needsLoadRef.current = false;
    setDurationSec(Number(resolved.duration) || 0);
    engine.load(resolved, { uri: srcUri }, 0);
    setIsPlaying(true);

    setPlays((prev) => {
      const k = String(resolved.id);
      const next = prunePlays({
        ...prev,
        [k]: { c: ((prev[k] && prev[k].c) || 0) + 1, last: Date.now() },
      });
      AsyncStorage.setItem('zenith_plays', JSON.stringify(next)).catch(() => {});
      return next;
    });
  }, [resolvePlayable, stopRadio]);

  const stepTrack = useCallback((dir) => {
    const q = queueRef.current;
    if (!q.length) return;
    const cur = indexRef.current;
    if (radioOnRef.current) {
      // Fin de file en mode radio : on attend le prochain titre au lieu de reboucler
      if (dir > 0 && cur >= q.length - 1) {
        radioWaitRef.current = true;
        if (Platform.OS === 'android') ToastAndroid.show('Prochain titre en préparation…', ToastAndroid.SHORT);
        if (radioFillRef.current) radioFillRef.current();
        return;
      }
      if (dir < 0 && cur <= 0) {
        playTrack(q[cur], q, cur, true);
        return;
      }
    }
    let i = cur;
    for (let n = 0; n < q.length; n++) {
      i = (i + dir + q.length) % q.length;
      if (hasSrc(q[i])) {
        playTrack(q[i], q, i, true);
        return;
      }
    }
  }, [playTrack]);

  const nextTrack = useCallback(() => stepTrack(1), [stepTrack]);
  const prevTrack = useCallback(() => stepTrack(-1), [stepTrack]);

  // ====== RADIO MAGIQUE ======
  const radioAppend = useCallback((t) => {
    const item = { ...t, radio: true, queued: false };
    const next = queueRef.current.concat(item);
    queueRef.current = next;
    setQueue(next);
    if (radioWaitRef.current) {
      radioWaitRef.current = false;
      playTrack(item, next, next.length - 1, true);
    }
  }, [playTrack]);

  // Choisit un titre au hasard dans le genre (parfois un genre voisin), sans répéter ni enchaîner le même artiste
  const radioPick = useCallback(async () => {
    const base = radioGenreRef.current;
    if (!base) return null;
    let genre = base;
    const nb = GENRE_NEIGHBORS[base.toLowerCase()];
    if (nb && Math.random() < 0.2) genre = nb[Math.floor(Math.random() * nb.length)];
    const gk = genre.toLowerCase();
    const played = radioPlayedRef.current;
    let pool = (radioPoolRef.current[gk] || []).filter((t) => !played.has(trackKey(t)));
    if (pool.length < 4) {
      const fresh = await fetchGenrePool(genre);
      const have = {};
      pool.forEach((t) => { have[trackKey(t)] = true; });
      fresh.forEach((t) => {
        const k = trackKey(t);
        if (!have[k] && !played.has(k)) { have[k] = true; pool.push(t); }
      });
    }
    radioPoolRef.current[gk] = pool;
    if (!pool.length) return null;
    const recent = radioRecentRef.current;
    const shuffled = shuffleArray(pool);
    const pick = shuffled.find((t) => !recent.includes(norm(t.artist_name))) || shuffled[0];
    radioPoolRef.current[gk] = pool.filter((t) => t !== pick);
    return pick;
  }, []);

  // Récupère le titre sur le serveur, ou le télécharge s'il n'y est pas encore
  const radioResolve = useCallback(async (cand) => {
    const k = trackKey(cand);
    const onServer = k && serverIndexRef.current[k];
    if (onServer) return onServer;
    setRadioStatus('Téléchargement : ' + cand.name);
    const data = await requestServerDownload(serverUrlRef.current, {
      ...cand,
      album_name: cand.album_name || 'Radio magique',
    });
    if (!data || !data.track) throw new Error('Réponse vide du serveur');
    loadServerData().catch(() => {});
    return normalizeServerTrack(data.track, serverUrlRef.current);
  }, [loadServerData]);

  const radioAhead = () => {
    const q = queueRef.current;
    let n = 0;
    for (let j = indexRef.current + 1; j < q.length; j++) if (q[j].radio) n++;
    return n;
  };

  const radioFill = useCallback(async () => {
    if (radioBusyRef.current || !radioOnRef.current || !radioGenreRef.current) return;
    radioBusyRef.current = true;
    let fails = 0;
    try {
      while (radioOnRef.current) {
        if (radioAhead() >= RADIO_AHEAD && !radioWaitRef.current) break;
        let cand = null;
        try { cand = await radioPick(); } catch (e) { cand = null; }
        if (!radioOnRef.current) break;
        if (!cand) {
          fails += 1;
          if (fails >= 3) { setRadioStatus('Aucun titre trouvé : vérifie ta connexion'); break; }
          continue;
        }
        const k = trackKey(cand);
        try {
          const t = await radioResolve(cand);
          if (!radioOnRef.current) break;
          radioPlayedRef.current.add(k);
          radioPlayedRef.current.add(trackKey(t));
          const rc = radioRecentRef.current;
          rc.push(norm(cand.artist_name));
          if (rc.length > 5) rc.shift();
          radioAppend(t);
          fails = 0;
          setRadioStatus('');
        } catch (e) {
          fails += 1;
          radioPlayedRef.current.add(k);
          setRadioStatus('Échec du téléchargement, je passe au suivant…');
          if (fails >= 4) { setRadioStatus('Téléchargement impossible : le serveur est-il joignable ?'); break; }
        }
      }
    } finally {
      radioBusyRef.current = false;
    }
  }, [radioPick, radioResolve, radioAppend]);
  radioFillRef.current = radioFill;

  const startRadio = async (seed) => {
    if (!seed || radioOnRef.current) return;
    radioOnRef.current = true;
    radioGenreRef.current = '';
    radioPoolRef.current = {};
    radioPlayedRef.current = new Set([trackKey(seed)]);
    radioRecentRef.current = [norm(seed.artist_name || seed.artist || '')];
    setRadioOn(true);
    setRadioGenre('');
    setRadioStatus('Recherche du genre musical…');
    try {
      const g = await detectGenre(seed);
      if (!radioOnRef.current) return;
      if (!g) throw new Error('Impossible de trouver le genre de ce titre.');
      radioGenreRef.current = g;
      setRadioGenre(g);
      setRadioStatus('');
      radioFill();
    } catch (e) {
      stopRadio(true);
      Alert.alert('Radio magique', String(e.message || e));
    }
  };

  // La radio garde toujours quelques titres d'avance dans la file
  useEffect(() => {
    if (radioOn) radioFill();
  }, [radioOn, currentIndex, queue.length, radioFill]);

  useEffect(() => {
    ctrl.cur = {
      onProgress: (p) => {
        if (typeof p.position === 'number') {
          setPositionSec(Math.floor(p.position / 1000));
          const pos = p.position / 1000;
          posRef.current = pos;
          if (Date.now() - lastSaveRef.current > 10000) {
            lastSaveRef.current = Date.now();
            saveLast();
          }
          const prev = lastPosRef.current;
          lastPosRef.current = pos;
          const d = pos - prev;
          if (prev >= 0 && d > 0 && d < 3) addListen(d);
        }
        if (typeof p.duration === 'number' && p.duration > 0) setDurationSec(Math.floor(p.duration / 1000));
      },
      onState: (p) => {
        setIsPlaying(p.state === ST('PLAYING'));
      },
      onEnd: () => nextTrack(),
      onNext: () => nextTrack(),
      onPrev: () => prevTrack(),
      onError: async () => {
        setIsPlaying(false);
        const t = currentTrackRef.current;
        if (!t || Date.now() - retryRef.current < 10000) return;
        retryRef.current = Date.now();
        const startMs = Math.floor(posRef.current * 1000);
        const { changed } = await switchServer();
        if (!changed || currentTrackRef.current !== t) return;
        const src = t.audio || t.previewUrl || t.audiodownload;
        if (!src) return;
        lastPosRef.current = -1;
        engine.load(t, { uri: src }, startMs);
        setIsPlaying(true);
        loadServerData();
      },
    };
  }, [nextTrack, prevTrack, addListen, saveLast, switchServer, loadServerData]);

  // Sauvegarde des stats quand on met en pause ou quand l'appli passe en arrière-plan
  useEffect(() => {
    if (!isPlaying) {
      flushListen();
      saveLast();
    }
  }, [isPlaying, flushListen, saveLast]);

  // Nouveau titre ou nouvelle file : on mémorise tout de suite
  useEffect(() => {
    saveLast();
  }, [queue, currentIndex, saveLast]);

  useEffect(() => {
    const sub = AppState.addEventListener('change', (st) => {
      if (st !== 'active') {
        flushListen();
        saveLast();
      }
    });
    return () => {
      if (sub && sub.remove) sub.remove();
    };
  }, [flushListen, saveLast]);

  const togglePlayPause = () => {
    if (!currentTrack) return;
    // Titre restauré au lancement : rien n'est encore chargé dans le lecteur, on le charge à la bonne position
    if (needsLoadRef.current) {
      const resolved = resolvePlayable(currentTrack);
      const src = resolved && (resolved.audio || resolved.previewUrl || resolved.audiodownload);
      if (!src) {
        Alert.alert('Lecture impossible', 'Aucun flux audio disponible pour ce titre.');
        return;
      }
      needsLoadRef.current = false;
      lastPosRef.current = -1;
      engine.load(resolved, { uri: src }, Math.floor(positionSec * 1000));
      setIsPlaying(true);
      return;
    }
    if (isPlaying) {
      engine.pause();
      setIsPlaying(false);
    } else {
      engine.play();
      setIsPlaying(true);
    }
  };

  // Lit une liste de titres (en retrouvant la version serveur quand elle existe)
  const playAll = (tracks, shuffle) => {
    const q0 = (tracks || []).map(resolvePlayable).filter(hasSrc);
    if (!q0.length) {
      Alert.alert('Lecture impossible', 'Aucun titre jouable dans cette liste.');
      return;
    }
    const q = shuffle ? shuffleArray(q0) : q0;
    playTrack(q[0], q, 0);
  };

  const addToQueue = (track) => {
    const resolved = resolvePlayable(track);
    if (!resolved || !hasSrc(resolved)) {
      Alert.alert('Ajout impossible', 'Téléchargez ce morceau sur le serveur pour le lire.');
      return;
    }
    const item = { ...resolved, audio: resolved.audio || resolved.previewUrl || resolved.audiodownload };
    // Rien en cours : on lance directement le titre
    if (indexRef.current < 0 || !queueRef.current.length) {
      playTrack(item);
      return;
    }
    const next = queueRef.current.slice();
    next.splice(indexRef.current + 1 + pendingQueued().length, 0, { ...item, queued: true });
    queueRef.current = next;
    setQueue(next);
    if (Platform.OS === 'android') ToastAndroid.show("Ajouté à la file d'attente", ToastAndroid.SHORT);
  };

  const addAllToQueue = (tracks) => {
    const list = (tracks || []).map(resolvePlayable).filter(hasSrc);
    if (!list.length) {
      Alert.alert('Ajout impossible', 'Aucun titre jouable dans cette liste.');
      return;
    }
    if (indexRef.current < 0 || !queueRef.current.length) {
      playTrack(list[0], list, 0);
      return;
    }
    const next = queueRef.current.slice();
    next.splice(indexRef.current + 1 + pendingQueued().length, 0, ...list.map((t) => ({ ...t, queued: true })));
    queueRef.current = next;
    setQueue(next);
    if (Platform.OS === 'android') ToastAndroid.show(`${list.length} titre(s) ajouté(s) à la file`, ToastAndroid.SHORT);
  };

  const removeFromQueue = (i) => {
    if (i <= indexRef.current) return;
    const next = queueRef.current.filter((_, j) => j !== i);
    queueRef.current = next;
    setQueue(next);
  };

  const toggleFavorite = (track) => {
    if (!track || !track.id) return;
    const c = resolvePlayable(track);
    setFavorites((prev) => {
      const exists = prev.some((x) => x.id === track.id || x.id === c.id);
      const next = exists ? prev.filter((x) => x.id !== track.id && x.id !== c.id) : [c, ...prev];
      AsyncStorage.setItem('zenith_favs', JSON.stringify(next)).catch(() => {});
      return next;
    });
  };

  const isFav = (track) => {
    if (!track) return false;
    const c = resolvePlayable(track);
    return favorites.some((x) => x.id === track.id || (c && x.id === c.id));
  };

  // ====== PLAYLISTS ======
  const persistPlaylists = (next) => {
    setPlaylists(next);
    AsyncStorage.setItem('zenith_playlists', JSON.stringify(next)).catch(() => {});
  };

  // `first` peut être un titre, une liste de titres, ou rien
  const createPlaylist = (name, first) => {
    const clean = String(name || '').trim().slice(0, 60);
    if (!clean) return;
    const arr = Array.isArray(first) ? first : first ? [first] : [];
    const seen = {};
    const tracks = [];
    arr.forEach((x) => {
      const t = resolvePlayable(x);
      if (t && t.id && !seen[t.id]) {
        seen[t.id] = true;
        tracks.push(t);
      }
    });
    const pl = { id: 'pl_' + Date.now().toString(36), name: clean, tracks };
    persistPlaylists([...playlists, pl]);
  };

  const addToPlaylist = (plId, track) => {
    const t = resolvePlayable(track);
    if (!t || !t.id) return;
    const pl = playlists.find((p) => p.id === plId);
    if (!pl) return;
    if ((pl.tracks || []).some((x) => x.id === t.id)) {
      Alert.alert('Déjà dans la playlist', `Ce titre est déjà dans « ${pl.name} ».`);
      return;
    }
    persistPlaylists(playlists.map((p) => (p.id === plId ? { ...p, tracks: [...(p.tracks || []), t] } : p)));
  };

  const removeFromPlaylist = (plId, trackId) => {
    persistPlaylists(
      playlists.map((p) => (p.id === plId ? { ...p, tracks: (p.tracks || []).filter((x) => x.id !== trackId) } : p))
    );
  };

  const deletePlaylist = (plId) => {
    const pl = playlists.find((p) => p.id === plId);
    if (!pl) return;
    Alert.alert('Supprimer la playlist', `« ${pl.name} » sera supprimée.`, [
      { text: 'Annuler', style: 'cancel' },
      {
        text: 'Supprimer',
        style: 'destructive',
        onPress: () => {
          persistPlaylists(playlists.filter((p) => p.id !== plId));
          setSelectedPlaylistId(null);
        },
      },
    ]);
  };

  // Vide le dossier musique du serveur (tout est déplacé dans un dossier de sauvegarde, rien n'est supprimé)
  const clearServerLibrary = () => {
    Alert.alert(
      'Vider la bibliothèque du serveur ?',
      'Tous les titres du dossier musique seront déplacés dans un dossier de sauvegarde sur le serveur.',
      [
        { text: 'Annuler', style: 'cancel' },
        {
          text: 'Continuer',
          style: 'destructive',
          onPress: () =>
            Alert.alert('Dernière confirmation', 'Les titres ne seront plus visibles dans Zenith. Vider maintenant ?', [
              { text: 'Annuler', style: 'cancel' },
              {
                text: 'Vider',
                style: 'destructive',
                onPress: async () => {
                  try {
                    const res = await fetchT(`${String(serverUrl).replace(/\/+$/, '')}/admin/backup-music`, {
                      method: 'POST',
                      headers: { 'Content-Type': 'application/json' },
                      body: JSON.stringify({ confirm: 'VIDER' }),
                    }, 60000);
                    const data = await res.json().catch(() => ({}));
                    if (!res.ok || data.error) throw new Error(data.error || `Erreur serveur (${res.status})`);

                    // Les favoris et playlists gardent leurs titres, marqués « à retélécharger »
                    const demote = (t) => (t && t.source === 'server' ? { ...t, source: 'archived', audio: '', audiodownload: '', previewUrl: '' } : t);
                    setFavorites((prev) => {
                      const next = prev.map(demote);
                      AsyncStorage.setItem('zenith_favs', JSON.stringify(next)).catch(() => {});
                      return next;
                    });
                    persistPlaylists(playlists.map((p) => ({ ...p, tracks: (p.tracks || []).map(demote) })));

                    // Plus rien à lire : on arrête le lecteur et on oublie la file sauvegardée
                    engine.pause();
                    setIsPlaying(false);
                    setQueue([]);
                    setCurrentIndex(-1);
                    needsLoadRef.current = false;
                    AsyncStorage.removeItem('zenith_last').catch(() => {});

                    await loadServerData();
                    Alert.alert('Bibliothèque vidée', `${data.moved} élément(s) déplacé(s) dans ${data.backup}`);
                  } catch (e) {
                    Alert.alert('Erreur', String(e.message || e));
                  }
                },
              },
            ]),
        },
      ]
    );
  };

  // ====== MIXES (suggestions façon Spotify) ======
  const mixes = useMemo(() => {
    const byId = {};
    [...serverTracks, ...favorites, ...playlists.reduce((acc, p) => acc.concat(p.tracks || []), [])].forEach((t) => {
      if (t && t.id && !byId[t.id]) byId[t.id] = t;
    });
    const playedIds = Object.keys(plays);
    const out = [];
    const push = (title, tracks) => {
      if (tracks.length < 3) return;
      out.push({ id: 'mix_' + out.length, title, tracks, colors: PL_COLORS[out.length % PL_COLORS.length] });
    };

    const topIds = [...playedIds].sort((x, y) => (plays[y].c - plays[x].c) || (plays[y].last - plays[x].last));
    push('Mix du moment', topIds.map((k) => byId[k]).filter(Boolean).slice(0, 30));

    const recentIds = [...playedIds].sort((x, y) => plays[y].last - plays[x].last);
    push('Écoutés récemment', recentIds.map((k) => byId[k]).filter(Boolean).slice(0, 20));

    push('Mix découverte', seededShuffle(serverTracks.filter((t) => !plays[String(t.id)]), mixSeed).slice(0, 30));
    push('Mix de tes likés', seededShuffle(favorites, mixSeed + 1).slice(0, 40));

    const byArtist = {};
    [...serverTracks, ...favorites].forEach((t) => {
      const a = t.artist_name;
      if (!a || a === 'Artiste inconnu') return;
      if (!byArtist[a]) byArtist[a] = {};
      byArtist[a][t.id] = t;
    });
    Object.keys(byArtist)
      .map((a) => ({ a, list: Object.values(byArtist[a]) }))
      .filter((x) => x.list.length >= 3)
      .sort((x, y) => y.list.length - x.list.length)
      .slice(0, 4)
      .forEach((x) => push('Mix ' + x.a, seededShuffle(x.list, mixSeed + 2)));

    push('Mix aléatoire', seededShuffle(serverTracks, mixSeed + 3).slice(0, 40));
    return out;
  }, [serverTracks, favorites, playlists, plays, mixSeed]);

  // ====== RECHERCHE ======
  const runWebSearch = useCallback(async (q) => {
    const clean = String(q || '').trim();
    if (!clean) {
      setWebResults([]);
      setSearchError('');
      return;
    }
    setSearchingWeb(true);
    setSearchError('');
    try {
      const results = await searchZenithWeb(serverUrl, clean);
      setWebResults(results);
    } catch (e) {
      setSearchError(String(e.message || e));
    } finally {
      setSearchingWeb(false);
    }
  }, [serverUrl]);

  const runItunesSearch = useCallback(async (q) => {
    const clean = String(q || '').trim();
    if (clean.length < 2) {
      setItunesArtists([]);
      setItunesAlbums([]);
      return;
    }
    try {
      const r = await searchItunes(clean);
      setItunesArtists(r.artists);
      setItunesAlbums(r.albums);
    } catch (e) {
      setItunesArtists([]);
      setItunesAlbums([]);
    }
  }, []);

  useEffect(() => {
    const t = setTimeout(() => {
      if (tab === 'search' && searchQuery.trim().length >= 2) {
        runWebSearch(searchQuery);
        runItunesSearch(searchQuery);
      } else if (!searchQuery.trim()) {
        setWebResults([]);
        setItunesArtists([]);
        setItunesAlbums([]);
        setSearchError('');
      }
    }, 450);
    return () => clearTimeout(t);
  }, [searchQuery, tab, runWebSearch, runItunesSearch]);

  const openArtist = async (artist) => {
    setArtistView({ artist, albums: [], tracks: [], loading: true, error: '' });
    try {
      const [al, so] = await Promise.all([
        itunesJson(`https://itunes.apple.com/lookup?id=${artist.id}&entity=album&limit=60&country=FR`),
        itunesJson(`https://itunes.apple.com/lookup?id=${artist.id}&entity=song&limit=10&country=FR`),
      ]);
      const albs = (al.results || [])
        .filter((x) => x.wrapperType === 'collection' && x.collectionId)
        .map(itunesAlbum)
        .sort((a, b) => String(b.year).localeCompare(String(a.year)));
      const trks = (so.results || []).filter((x) => x.wrapperType === 'track' && x.trackId).map(itunesTrack);
      setArtistView((prev) => (prev && prev.artist.id === artist.id ? { ...prev, albums: albs, tracks: trks, loading: false } : prev));
    } catch (e) {
      setArtistView((prev) => (prev && prev.artist.id === artist.id ? { ...prev, loading: false, error: String(e.message || e) } : prev));
    }
  };

  const openAlbum = async (album) => {
    setAlbumView({ album, tracks: [], loading: true, error: '' });
    try {
      const j = await itunesJson(`https://itunes.apple.com/lookup?id=${album.id}&entity=song&country=FR`);
      const trks = (j.results || [])
        .filter((x) => x.wrapperType === 'track' && x.trackId)
        .map(itunesTrack)
        .sort((a, b) => (a.trackNumber || 0) - (b.trackNumber || 0));
      setAlbumView((prev) => (prev && prev.album.id === album.id ? { ...prev, tracks: trks, loading: false } : prev));
    } catch (e) {
      setAlbumView((prev) => (prev && prev.album.id === album.id ? { ...prev, loading: false, error: String(e.message || e) } : prev));
    }
  };

  const handleDownloadToServer = async (item) => {
    const key = item.videoId || item.id;
    if (!key || downloadingIds[key]) return;
    setDownloadingIds((prev) => ({ ...prev, [key]: true }));
    try {
      const data = await requestServerDownload(serverUrl, {
        ...item,
        name: item.title || item.name,
        artist_name: item.artist || item.artist_name,
        album_name: item.album || item.album_name || 'Serveur Zenith',
      });
      setWebResults((prev) =>
        prev.map((r) => ((r.videoId || r.id) === key ? { ...r, alreadyOnServer: true, serverTrack: data.track } : r))
      );
      await loadServerData();
      Alert.alert('Téléchargé', `${item.title || item.name} a été ajouté au serveur Zenith.`);
    } catch (e) {
      Alert.alert('Erreur de téléchargement', String(e.message || e));
    } finally {
      setDownloadingIds((prev) => {
        const next = { ...prev };
        delete next[key];
        return next;
      });
    }
  };

  const downloadBatchToServer = useCallback(async (tracks, label = 'la sélection') => {
    if (isBatchDownloading) return;
    const list = Array.isArray(tracks) ? tracks : [];
    const candidates = list.filter((t) => {
      const k = trackKey(t);
      const already = !!t.alreadyOnServer || !!(k && serverIndex[k]);
      return canDownload(t) && !already;
    });

    if (!candidates.length) {
      Alert.alert('Déjà présent', `Tous les morceaux de ${label} sont déjà sur le serveur ou non téléchargeables.`);
      return;
    }

    setIsBatchDownloading(true);
    let okCount = 0;
    let failCount = 0;

    try {
      for (let i = 0; i < candidates.length; i++) {
        const item = candidates[i];
        setBatchStatus(`${i + 1}/${candidates.length}`);
        try {
          await requestServerDownload(serverUrl, {
            ...item,
            name: item.title || item.name,
            artist_name: item.artist || item.artist_name,
            album_name: item.album || item.album_name || label,
          });
          okCount += 1;
        } catch (e) {
          failCount += 1;
        }
      }
      await loadServerData();
      Alert.alert(
        'Téléchargement terminé',
        `${okCount} titre(s) ajouté(s) sur le serveur${failCount ? `, ${failCount} échec(s)` : ''}.`
      );
    } finally {
      setBatchStatus('');
      setIsBatchDownloading(false);
    }
  }, [isBatchDownloading, serverIndex, serverUrl, loadServerData]);

  const filteredServerTracks = useMemo(() => {
    const q = norm(searchQuery);
    if (!q) return serverTracks;
    return serverTracks.filter(
      (t) =>
        norm(t.name).includes(q) ||
        norm(t.artist_name).includes(q) ||
        norm(t.album_name).includes(q)
    );
  }, [serverTracks, searchQuery]);

  // Vrai quand tous les titres téléchargeables de la liste sont déjà sur le serveur
  const isAllOnServer = (tracks) => {
    const list = Array.isArray(tracks) ? tracks : [];
    if (!list.length) return false;
    return list.every((t) => {
      const k = trackKey(t);
      return !canDownload(t) || !!t.alreadyOnServer || !!(k && serverIndex[k]);
    });
  };

  // ====== STATISTIQUES D'ÉCOUTE ======
  const stats = useMemo(() => {
    const now = new Date();
    const week = [];
    let weekTotal = 0;
    for (let i = 6; i >= 0; i--) {
      const d = new Date(now.getFullYear(), now.getMonth(), now.getDate() - i);
      const v = listen.days[dayKey(d)] || 0;
      weekTotal += v;
      week.push({ key: dayKey(d), label: ['D', 'L', 'M', 'M', 'J', 'V', 'S'][d.getDay()], value: v, today: i === 0 });
    }
    const maxDay = Math.max(1, ...week.map((x) => x.value));
    const topArtists = Object.keys(listen.artists)
      .map((a) => ({ name: a, sec: listen.artists[a] }))
      .sort((x, y) => y.sec - x.sec)
      .slice(0, 5);
    const known = {};
    [...serverTracks, ...favorites, ...playlists.reduce((acc, p) => acc.concat(p.tracks || []), [])].forEach((t) => {
      if (t && t.id && !known[t.id]) known[t.id] = t;
    });
    const topTracks = Object.keys(plays)
      .filter((k) => known[k])
      .sort((x, y) => (plays[y].c - plays[x].c) || (plays[y].last - plays[x].last))
      .slice(0, 5)
      .map((k) => ({ track: known[k], count: plays[k].c }));
    return {
      today: listen.days[dayKey(now)] || 0,
      weekTotal,
      total: listen.total,
      week,
      maxDay,
      topArtists,
      topTracks,
    };
  }, [listen, plays, serverTracks, favorites, playlists]);

  // Résultats internet normalisés (même format que les autres pistes, pour la file de lecture)
  const webList = useMemo(
    () =>
      webResults.map((w) => ({
        id: 'web_' + (w.videoId || w.id || ''),
        videoId: w.videoId,
        source: 'youtube',
        name: w.title || w.name,
        artist_name: w.artist || w.artist_name,
        album_name: w.album || w.album_name || 'Serveur Zenith',
        image: w.thumbnail || w.image || '',
        audio: w.previewUrl || w.audio || '',
        duration: w.duration || 0,
        alreadyOnServer: !!w.alreadyOnServer,
        serverTrack: w.serverTrack || null,
      })),
    [webResults]
  );

  // ====== RENDUS ======
  const renderTrackRow = (item, list, index, opts) => {
    const dlKey = item.videoId || item.id;
    const isBusy = !!downloadingIds[dlKey];
    const k = trackKey(item);
    const already = !!item.alreadyOnServer || !!(k && serverIndex[k]);
    const showDownload = canDownload(item) && !already;
    const fav = isFav(item);
    const sourceLabel =
      item.source === 'server' ? 'Serveur'
        : already ? 'Sur le serveur'
          : item.source === 'itunes' ? 'Aperçu 30 s'
            : item.source === 'archived' ? 'À retélécharger'
              : 'Internet';

    return (
      <View style={[styles.trackRow, rowTight]} key={String(item.id)}>
        <TouchableOpacity
          style={styles.trackMain}
          onLongPress={() => addToQueue(item)}
          onPress={() => {
            if (item.serverTrack) playTrack(item.serverTrack);
            else if (already && k && serverIndex[k]) playTrack(serverIndex[k], list, index);
            else if (item.audio || item.previewUrl || item.audiodownload) {
              playTrack({ ...item, audio: item.audio || item.previewUrl || item.audiodownload }, list, index);
            } else {
              Alert.alert('Aperçu indisponible', 'Téléchargez ce morceau sur le serveur pour le lire.');
            }
          }}
        >
          {item.image || item.thumbnail ? (
            <Image source={{ uri: item.image || item.thumbnail }} style={[styles.cover, coverSize]} />
          ) : (
            <View style={[styles.cover, styles.coverPlaceholder, coverSize]}>
              <Ionicons name="musical-notes" size={20} color={MUTED} />
            </View>
          )}
          <View style={styles.trackMeta}>
            <Text style={styles.trackTitle} numberOfLines={1}>{item.name || item.title}</Text>
            <Text style={styles.trackSub} numberOfLines={1}>
              {sourceLabel} · {item.artist_name || item.artist || 'Inconnu'}
            </Text>
          </View>
        </TouchableOpacity>

        {showDownload ? (
          <TouchableOpacity style={[styles.dlBtn, compact && styles.dlBtnCompact]} onPress={() => handleDownloadToServer(item)} disabled={isBusy}>
            {isBusy ? (
              <ActivityIndicator size="small" color="#000" />
            ) : (
              <Ionicons name="cloud-download-outline" size={18} color="#000" />
            )}
          </TouchableOpacity>
        ) : already && item.source !== 'server' ? (
          <Ionicons name="checkmark-circle" size={22} color={GREEN} style={{ marginHorizontal: 6 }} />
        ) : null}

        <TouchableOpacity onPress={() => setPickTrack(item)} style={[styles.iconBtn, iconTight]}>
          <Ionicons name="add-circle-outline" size={20} color={MUTED} />
        </TouchableOpacity>

        <TouchableOpacity onPress={() => toggleFavorite(item)} style={[styles.iconBtn, iconTight]}>
          <Ionicons name={fav ? 'heart' : 'heart-outline'} size={20} color={fav ? GREEN : MUTED} />
        </TouchableOpacity>

        {opts && opts.onRemove ? (
          <TouchableOpacity onPress={opts.onRemove} style={[styles.iconBtn, iconTight]}>
            <Ionicons name="trash-outline" size={19} color="#ff6b6b" />
          </TouchableOpacity>
        ) : null}
      </View>
    );
  };

  const renderAlbumRow = (al) => (
    <TouchableOpacity key={'al' + al.id} style={styles.trackRow} onPress={() => openAlbum(al)}>
      {al.image ? (
        <Image source={{ uri: al.image }} style={styles.cover} />
      ) : (
        <View style={[styles.cover, styles.coverPlaceholder]}>
          <Ionicons name="disc-outline" size={22} color={MUTED} />
        </View>
      )}
      <View style={styles.trackMeta}>
        <Text style={styles.trackTitle} numberOfLines={1}>{al.name}</Text>
        <Text style={styles.trackSub} numberOfLines={1}>
          {al.artist_name}{al.year ? ' · ' + al.year : ''}{al.trackCount ? ' · ' + al.trackCount + ' titres' : ''}
        </Text>
      </View>
      <Ionicons name="chevron-forward" size={18} color={MUTED} />
    </TouchableOpacity>
  );

  const renderPlayButtons = (tracks) => (
    <View style={styles.plActions}>
      <TouchableOpacity style={[styles.playAllBtn, styles.actBtn]} onPress={() => playAll(tracks, false)}>
        <Ionicons name="play" size={15} color="#000" />
        <Text style={styles.playAllLabel}>Lire</Text>
      </TouchableOpacity>
      <TouchableOpacity style={[styles.playAllBtn, styles.actBtn]} onPress={() => playAll(tracks, true)}>
        <Ionicons name="shuffle" size={15} color="#000" />
        <Text style={styles.playAllLabel}>Aléatoire</Text>
      </TouchableOpacity>
      <TouchableOpacity style={[styles.playAllBtn, styles.actBtn, { backgroundColor: CARD2 }]} onPress={() => addAllToQueue(tracks)}>
        <Ionicons name="list" size={15} color="#FFF" />
        <Text style={[styles.playAllLabel, { color: '#FFF' }]}>File</Text>
      </TouchableOpacity>
    </View>
  );

  const renderHome = () => {
    const h = new Date().getHours();
    const greeting = h >= 6 && h < 12 ? 'Bonjour' : h >= 12 && h < 18 ? 'Bon après-midi' : 'Bonsoir';
    return (
      <FlatList
        style={styles.scroll}
        contentContainerStyle={{ paddingBottom: 16 }}
        data={serverTracks}
        keyExtractor={(t, i) => String(t.id || i)}
        renderItem={({ item, index }) => renderTrackRow(item, serverTracks, index)}
        initialNumToRender={12}
        maxToRenderPerBatch={10}
        windowSize={7}
        ListHeaderComponent={(
          <View>
        <Text style={styles.greet}>{greeting}</Text>
        <Text style={styles.greetSub}>
          Écouté aujourd'hui : {fmtDuration(stats.today)} · Total : {fmtDuration(stats.total)}
        </Text>

        <View style={styles.tilesWrap}>
          <TouchableOpacity style={styles.tile} onPress={() => setListView({ type: 'liked' })}>
            <LinearGradient colors={LIKED_COLORS} style={styles.tileArt}>
              <Ionicons name="heart" size={22} color="#FFF" />
            </LinearGradient>
            <Text style={styles.tileText} numberOfLines={2}>Titres likés</Text>
          </TouchableOpacity>
          {playlists.slice(0, 5).map((p, i) => (
            <TouchableOpacity key={p.id} style={styles.tile} onPress={() => setSelectedPlaylistId(p.id)}>
              <LinearGradient colors={PL_COLORS[i % PL_COLORS.length]} style={styles.tileArt}>
                <Ionicons name="musical-notes" size={20} color="#FFF" />
              </LinearGradient>
              <Text style={styles.tileText} numberOfLines={2}>{p.name}</Text>
            </TouchableOpacity>
          ))}
        </View>

        {mixes.length > 0 && (
          <View>
            <View style={styles.plHeader}>
              <Text style={[styles.sectionTitle, { marginTop: 14 }]}>Faits pour toi</Text>
              <TouchableOpacity onPress={() => setMixSeed(Date.now() % 2147483647)}>
                <Ionicons name="refresh" size={20} color={GREEN} />
              </TouchableOpacity>
            </View>
            <ScrollView horizontal showsHorizontalScrollIndicator={false} style={{ marginBottom: 6 }}>
              {mixes.map((m) => (
                <TouchableOpacity
                  key={m.id}
                  style={styles.mixCard}
                  onPress={() => setListView({ type: 'mix', title: m.title, tracks: m.tracks, colors: m.colors })}
                >
                  <LinearGradient colors={m.colors} style={styles.mixArt}>
                    <Text style={styles.mixTitle} numberOfLines={3}>{m.title}</Text>
                  </LinearGradient>
                  <Text style={styles.trackSub} numberOfLines={1}>{m.tracks.length} titres</Text>
                </TouchableOpacity>
              ))}
            </ScrollView>
          </View>
        )}

        <View style={styles.plHeader}>
          <Text style={[styles.sectionTitle, { marginTop: 14 }]}>Serveur Zenith ({serverTracks.length})</Text>
          <TouchableOpacity onPress={() => loadServerData()}>
            <Ionicons name="refresh" size={20} color={GREEN} />
          </TouchableOpacity>
        </View>

        {loadingServer && <ActivityIndicator size="small" color={GREEN} style={{ marginVertical: 10 }} />}
          </View>
        )}
      />
    );
  };

  const renderSearch = () => (
    <View style={styles.flex1}>
      <View style={styles.searchBox}>
        <Ionicons name="search" size={24} color="#121212" />
        <TextInput
          style={styles.searchInput}
          value={searchQuery}
          onChangeText={setSearchQuery}
          placeholder="Que souhaitez-vous écouter ?"
          placeholderTextColor="#5F5F5F"
          returnKeyType="search"
          onSubmitEditing={() => { runWebSearch(searchQuery); runItunesSearch(searchQuery); }}
        />
        {searchQuery.length > 0 && (
          <TouchableOpacity onPress={() => { setSearchQuery(''); setWebResults([]); setItunesArtists([]); setItunesAlbums([]); }}>
            <Ionicons name="close-circle" size={20} color="#5F5F5F" />
          </TouchableOpacity>
        )}
      </View>

      {searchQuery.trim().length < 2 && (
        <ScrollView style={styles.scroll} contentContainerStyle={{ paddingBottom: 16 }}>
          <Text style={styles.sectionTitle}>Explorer</Text>
          <View style={styles.tilesWrap}>
            {BROWSE.map((b) => (
              <TouchableOpacity key={b.label} activeOpacity={0.85} style={[styles.browseCard, { backgroundColor: b.color }]} onPress={() => setSearchQuery(b.query)}>
                <Text style={styles.browseText}>{b.label}</Text>
                <Ionicons name={b.icon} size={44} color="rgba(0,0,0,0.28)" style={styles.browseIcon} />
              </TouchableOpacity>
            ))}
          </View>
        </ScrollView>
      )}

      {searchingWeb && <ActivityIndicator size="small" color={GREEN} style={{ marginBottom: 8 }} />}
      {!!searchError && <Text style={styles.errText}>{searchError}</Text>}

      {searchQuery.trim().length >= 2 && (
      <ScrollView style={styles.scroll} contentContainerStyle={{ paddingBottom: 16 }}>
        {itunesArtists.length > 0 && (
          <View>
            <Text style={styles.sectionTitle}>Artistes</Text>
            {itunesArtists.map((a, i) => (
              <TouchableOpacity key={'ar' + a.id} style={styles.trackRow} onPress={() => openArtist(a)}>
                <LinearGradient colors={PL_COLORS[i % PL_COLORS.length]} style={styles.artistAvatar}>
                  <Text style={styles.artistInitial}>{(a.name || '?').charAt(0).toUpperCase()}</Text>
                </LinearGradient>
                <View style={styles.trackMeta}>
                  <Text style={styles.trackTitle} numberOfLines={1}>{a.name}</Text>
                  <Text style={styles.trackSub} numberOfLines={1}>Artiste{a.genre ? ' · ' + a.genre : ''}</Text>
                </View>
                <Ionicons name="chevron-forward" size={18} color={MUTED} />
              </TouchableOpacity>
            ))}
          </View>
        )}

        {itunesAlbums.length > 0 && (
          <View>
            <Text style={[styles.sectionTitle, { marginTop: 16 }]}>Albums</Text>
            {itunesAlbums.map((al) => renderAlbumRow(al))}
          </View>
        )}

        <Text style={[styles.sectionTitle, { marginTop: 16 }]}>Sur le serveur ({filteredServerTracks.length})</Text>
        {filteredServerTracks.slice(0, 10).map((t, idx) => renderTrackRow(t, filteredServerTracks, idx))}

        <Text style={[styles.sectionTitle, { marginTop: 16 }]}>
          Résultats Internet ({webResults.length})
        </Text>
        {webResults.length === 0 && !searchingWeb ? (
          <Text style={styles.mutedText}>
            Tape au moins 2 caractères pour chercher des artistes, des albums et des titres.
          </Text>
        ) : (
          webList.map((n, idx) => renderTrackRow(n, webList, idx))
        )}
      </ScrollView>
      )}
    </View>
  );

  const renderArtistView = () => {
    const v = artistView;
    const a = v.artist;
    return (
      <View style={styles.flex1}>
        <TouchableOpacity style={styles.backRow} onPress={() => setArtistView(null)}>
          <Ionicons name="arrow-back" size={20} color="#FFF" />
          <Text style={styles.backLabel}>Retour</Text>
        </TouchableOpacity>

        <ScrollView style={styles.scroll} contentContainerStyle={{ paddingBottom: 16 }}>
          <View style={styles.artistHead}>
            <LinearGradient colors={PL_COLORS[0]} style={styles.artistCircle}>
              <Text style={styles.artistBigInitial}>{(a.name || '?').charAt(0).toUpperCase()}</Text>
            </LinearGradient>
            <View style={{ flex: 1, marginLeft: 14 }}>
              <Text style={styles.albumBigTitle} numberOfLines={2}>{a.name}</Text>
              <Text style={styles.trackSub}>
                {a.genre ? a.genre + ' · ' : ''}{v.albums.length} album(s)
              </Text>
              {v.tracks.length > 0 && renderPlayButtons(v.tracks)}
            </View>
          </View>

          {v.loading && <ActivityIndicator size="small" color={GREEN} style={{ marginVertical: 12 }} />}
          {!!v.error && <Text style={styles.errText}>{v.error}</Text>}

          {v.tracks.length > 0 && (
            <View>
              <Text style={styles.sectionTitle}>Titres populaires</Text>
              {v.tracks.map((t, i) => renderTrackRow(t, v.tracks, i))}
            </View>
          )}

          {v.albums.length > 0 && (
            <View>
              <Text style={[styles.sectionTitle, { marginTop: 16 }]}>Albums</Text>
              {v.albums.map((al) => renderAlbumRow(al))}
            </View>
          )}
        </ScrollView>
      </View>
    );
  };

  const renderAlbumView = () => {
    const v = albumView;
    const al = v.album;
    const itAllOnServer = isAllOnServer(v.tracks);
    return (
      <View style={styles.flex1}>
        <TouchableOpacity style={styles.backRow} onPress={() => setAlbumView(null)}>
          <Ionicons name="arrow-back" size={20} color="#FFF" />
          <Text style={styles.backLabel}>Retour</Text>
        </TouchableOpacity>

        <FlatList
          data={v.tracks}
          keyExtractor={(item) => String(item.id)}
          renderItem={({ item, index }) => renderTrackRow(item, v.tracks, index)}
          ListHeaderComponent={(
            <View>
              <View style={[styles.albumDetailHeader, styles.noSideMargin]}>
                {al.image ? (
                  <Image source={{ uri: al.image }} style={[styles.albumBigCover, headerCover]} />
                ) : (
                  <View style={[styles.albumBigCover, styles.coverPlaceholder, headerCover]}>
                    <Ionicons name="disc" size={36} color={MUTED} />
            </View>
          )}
          <View style={{ flex: 1, marginLeft: 12 }}>
            <Text style={styles.albumBigTitle} numberOfLines={2}>{al.name}</Text>
            <Text style={styles.trackSub} numberOfLines={1}>{al.artist_name}</Text>
            <Text style={styles.trackSub}>{al.year ? al.year + ' · ' : ''}{v.tracks.length || al.trackCount} titre(s)</Text>
            {v.tracks.length > 0 && renderPlayButtons(v.tracks)}
            {v.tracks.length > 0 && (
              <TouchableOpacity
                style={[styles.playAllBtn, styles.actBtn, { backgroundColor: itAllOnServer ? CARD2 : BLUE }]}
                disabled={isBatchDownloading || itAllOnServer}
                onPress={() => downloadBatchToServer(v.tracks, al.name || 'Album')}
              >
                <Ionicons
                  name={itAllOnServer ? 'checkmark-circle' : 'cloud-download-outline'}
                  size={15}
                  color={itAllOnServer ? GREEN : '#FFF'}
                />
                <Text style={[styles.playAllLabel, { color: itAllOnServer ? GREEN : '#FFF' }]}>
                  {itAllOnServer ? 'Sur le serveur ✓' : isBatchDownloading && batchStatus ? `Téléchargement ${batchStatus}` : "Télécharger l'album"}
                </Text>
              </TouchableOpacity>
            )}
          </View>
        </View>

        {v.loading && <ActivityIndicator size="small" color={GREEN} style={{ marginVertical: 12 }} />}
        {!!v.error && <Text style={styles.errText}>{v.error}</Text>}
            </View>
          )}
          contentContainerStyle={{ paddingHorizontal: 14, paddingBottom: 16 }}
        />
      </View>
    );
  };

  const renderAlbums = () => {
    if (selectedAlbum) {
      const albumAllOnServer = isAllOnServer(selectedAlbum.tracks);
      return (
        <View style={styles.flex1}>
          <TouchableOpacity style={styles.backRow} onPress={() => setSelectedAlbum(null)}>
            <Ionicons name="arrow-back" size={20} color="#FFF" />
            <Text style={styles.backLabel}>Tous les albums</Text>
          </TouchableOpacity>

          <FlatList
            data={selectedAlbum.tracks || []}
            keyExtractor={(item) => String(item.id)}
            renderItem={({ item, index }) => renderTrackRow(item, selectedAlbum.tracks, index)}
            ListHeaderComponent={(
              <View>
                <View style={[styles.albumDetailHeader, styles.noSideMargin]}>
                  {selectedAlbum.image ? (
                    <Image source={{ uri: selectedAlbum.image }} style={[styles.albumBigCover, headerCover]} />
                  ) : (
                    <View style={[styles.albumBigCover, styles.coverPlaceholder, headerCover]}>
                      <Ionicons name="disc" size={36} color={MUTED} />
              </View>
            )}
            <View style={{ flex: 1, marginLeft: 12 }}>
              <Text style={styles.albumBigTitle} numberOfLines={2}>{selectedAlbum.name}</Text>
              <Text style={styles.trackSub}>{selectedAlbum.artist_name}</Text>
              <Text style={styles.trackSub}>{(selectedAlbum.tracks || []).length} titre(s)</Text>
              <View style={{ flexDirection: 'row', flexWrap: 'wrap', marginTop: 8, rowGap: 6 }}>
                <TouchableOpacity
                  style={styles.playAllBtn}
                  onPress={() => {
                    if (selectedAlbum.tracks && selectedAlbum.tracks.length > 0) {
                      playTrack(selectedAlbum.tracks[0], selectedAlbum.tracks, 0);
                    }
                  }}
                >
                  <Ionicons name="play" size={15} color="#000" />
                  <Text style={styles.playAllLabel}>Lire l'album</Text>
                </TouchableOpacity>

                <TouchableOpacity
                  style={[styles.playAllBtn, { backgroundColor: albumAllOnServer ? CARD2 : BLUE, marginLeft: 8 }]}
                  disabled={isBatchDownloading || albumAllOnServer}
                  onPress={() => downloadBatchToServer(selectedAlbum.tracks || [], selectedAlbum.name || 'Album')}
                >
                  <Ionicons
                    name={albumAllOnServer ? 'checkmark-circle' : 'cloud-download-outline'}
                    size={15}
                    color={albumAllOnServer ? GREEN : '#FFF'}
                  />
                  <Text style={[styles.playAllLabel, { color: albumAllOnServer ? GREEN : '#FFF' }]}>
                    {albumAllOnServer ? 'Sur le serveur ✓' : isBatchDownloading && batchStatus ? `Téléchargement ${batchStatus}` : 'Télécharger'}
                  </Text>
                </TouchableOpacity>
              </View>
            </View>
          </View>
              </View>
            )}
            contentContainerStyle={{ paddingHorizontal: 14, paddingBottom: 16 }}
          />
        </View>
      );
    }

    return (
      <View style={styles.flex1}>
        <View style={styles.sectionHeader}>
          <Text style={styles.sectionTitle}>Albums ({albums.length})</Text>
          <TouchableOpacity onPress={() => loadServerData()}>
            <Ionicons name="refresh" size={20} color={GREEN} />
          </TouchableOpacity>
        </View>

        <FlatList
          data={albums}
          key={'grid' + albumColumns}
          numColumns={albumColumns}
          columnWrapperStyle={{ gap: 12, paddingHorizontal: 14 }}
          keyExtractor={(item) => String(item.id)}
          renderItem={({ item }) => (
            <TouchableOpacity style={[styles.albumCard, { width: albumCardWidth }]} onPress={() => setSelectedAlbum(item)}>
              {item.image ? (
                <Image source={{ uri: item.image }} style={styles.albumGridCover} />
              ) : (
                <View style={[styles.albumGridCover, styles.coverPlaceholder]}>
                  <Ionicons name="disc-outline" size={38} color={MUTED} />
                </View>
              )}
              <Text style={styles.trackTitle} numberOfLines={1}>{item.name}</Text>
              <Text style={styles.trackSub} numberOfLines={1}>
                {item.artist_name} · {item.trackCount || (item.tracks && item.tracks.length) || 0} titres
              </Text>
            </TouchableOpacity>
          )}
          ListEmptyComponent={<Text style={styles.mutedText}>Aucun album trouvé sur le serveur.</Text>}
          contentContainerStyle={{ paddingBottom: 16 }}
        />
      </View>
    );
  };

  // Détail "Titres likés" ou d'un mix suggéré
  const renderListDetail = () => {
    const isLiked = listView.type === 'liked';
    const tracks = isLiked ? favorites : listView.tracks;
    const colors = isLiked ? LIKED_COLORS : listView.colors;
    const title = isLiked ? 'Titres likés' : listView.title;
    return (
      <View style={styles.flex1}>
        <TouchableOpacity style={styles.backRow} onPress={() => setListView(null)}>
          <Ionicons name="arrow-back" size={20} color="#FFF" />
          <Text style={styles.backLabel}>Retour</Text>
        </TouchableOpacity>

        <FlatList
          data={tracks}
          keyExtractor={(item) => String(item.id)}
          renderItem={({ item, index }) => renderTrackRow(item, tracks, index)}
          ListEmptyComponent={
            <Text style={styles.mutedText}>Aucun titre pour le moment. Appuie sur le cœur d'un morceau pour le liker.</Text>
          }
          ListHeaderComponent={(
            <View>
              <View style={[styles.albumDetailHeader, styles.noSideMargin]}>
                <LinearGradient colors={colors} style={[styles.albumBigCover, styles.coverPlaceholder, headerCover]}>
                  <Ionicons name={isLiked ? 'heart' : 'sparkles'} size={36} color="#FFF" />
                </LinearGradient>
                <View style={{ flex: 1, marginLeft: 12 }}>
                  <Text style={styles.albumBigTitle} numberOfLines={2}>{title}</Text>
                  <Text style={styles.trackSub}>{isLiked ? 'Playlist' : 'Mix pour toi'} · {tracks.length} titre(s)</Text>
                  {renderPlayButtons(tracks)}
                  {!isLiked && (
                    <TouchableOpacity
                      style={[styles.playAllBtn, styles.actBtn, { backgroundColor: CARD2 }]}
                      onPress={() => {
                        createPlaylist(title, tracks);
                        Alert.alert('Playlist créée', `« ${title} » est dans ta bibliothèque.`);
                      }}
                    >
                      <Ionicons name="add" size={15} color="#FFF" />
                      <Text style={[styles.playAllLabel, { color: '#FFF' }]}>Enregistrer en playlist</Text>
                    </TouchableOpacity>
                  )}
                </View>
              </View>
            </View>
          )}
          contentContainerStyle={{ paddingHorizontal: 14, paddingBottom: 16 }}
        />
      </View>
    );
  };

  const renderPlaylistDetail = () => {
    const plTracks = activePlaylist.tracks || [];
    const plAllOnServer = isAllOnServer(plTracks);
    return (
      <View style={styles.flex1}>
        <TouchableOpacity style={styles.backRow} onPress={() => setSelectedPlaylistId(null)}>
          <Ionicons name="arrow-back" size={20} color="#FFF" />
          <Text style={styles.backLabel}>Retour</Text>
        </TouchableOpacity>

        <FlatList
          data={plTracks}
          keyExtractor={(item, i) => String(item.id || i)}
          renderItem={({ item, index }) =>
            renderTrackRow(item, plTracks, index, { onRemove: () => removeFromPlaylist(activePlaylist.id, item.id) })
          }
          ListEmptyComponent={
            <Text style={styles.mutedText}>Playlist vide. Utilise le bouton + sur un titre pour l'ajouter ici.</Text>
          }
          ListHeaderComponent={(
            <View>
              <View style={[styles.albumDetailHeader, styles.noSideMargin]}>
                <View style={[styles.albumBigCover, styles.coverPlaceholder, headerCover]}>
                  <Ionicons name="musical-notes" size={36} color={GREEN} />
                </View>
                <View style={{ flex: 1, marginLeft: 12 }}>
                  <Text style={styles.albumBigTitle} numberOfLines={2}>{activePlaylist.name}</Text>
                  <Text style={styles.trackSub}>{plTracks.length} titre(s)</Text>
                  <View style={{ flexDirection: 'row', flexWrap: 'wrap', alignItems: 'center', marginTop: 8, rowGap: 6 }}>
                    <TouchableOpacity
                      style={styles.playAllBtn}
                      onPress={() => {
                        if (plTracks.length > 0) playTrack(plTracks[0], plTracks, 0);
                      }}
                    >
                      <Ionicons name="play" size={15} color="#000" />
                      <Text style={styles.playAllLabel}>Lire</Text>
                    </TouchableOpacity>

                    <TouchableOpacity style={[styles.playAllBtn, { marginLeft: 8 }]} onPress={() => playAll(plTracks, true)}>
                      <Ionicons name="shuffle" size={15} color="#000" />
                      <Text style={styles.playAllLabel}>Aléatoire</Text>
                    </TouchableOpacity>

                    <TouchableOpacity
                      style={[styles.playAllBtn, { backgroundColor: plAllOnServer ? CARD2 : BLUE, marginLeft: 8 }]}
                      disabled={isBatchDownloading || plAllOnServer}
                      onPress={() => downloadBatchToServer(plTracks, activePlaylist.name || 'Playlist')}
                    >
                      <Ionicons
                        name={plAllOnServer ? 'checkmark-circle' : 'cloud-download-outline'}
                        size={15}
                        color={plAllOnServer ? GREEN : '#FFF'}
                      />
                      <Text style={[styles.playAllLabel, { color: plAllOnServer ? GREEN : '#FFF' }]}>
                        {plAllOnServer ? 'Sur le serveur ✓' : isBatchDownloading && batchStatus ? `Téléchargement ${batchStatus}` : 'Télécharger la playlist'}
                      </Text>
                    </TouchableOpacity>

                    <TouchableOpacity style={styles.plDeleteBtn} onPress={() => deletePlaylist(activePlaylist.id)}>
                      <Ionicons name="trash-outline" size={16} color="#ff6b6b" />
                    </TouchableOpacity>
                  </View>
                </View>
              </View>
            </View>
          )}
          contentContainerStyle={{ paddingHorizontal: 14, paddingBottom: 16 }}
        />
      </View>
    );
  };

  const renderStats = () => (
    <View style={styles.statsCard}>
      <Text style={styles.statsTitle}>Statistiques d'écoute</Text>

      <View style={styles.statsRow}>
        <View style={styles.statBox}>
          <Text style={styles.statValue} numberOfLines={1} adjustsFontSizeToFit>{fmtDuration(stats.today)}</Text>
          <Text style={styles.statLabel}>Aujourd'hui</Text>
        </View>
        <View style={styles.statBox}>
          <Text style={styles.statValue} numberOfLines={1} adjustsFontSizeToFit>{fmtDuration(stats.weekTotal)}</Text>
          <Text style={styles.statLabel}>7 derniers jours</Text>
        </View>
        <View style={styles.statBox}>
          <Text style={styles.statValue} numberOfLines={1} adjustsFontSizeToFit>{fmtDuration(stats.total)}</Text>
          <Text style={styles.statLabel}>Total</Text>
        </View>
      </View>

      <View style={styles.barsRow}>
        {stats.week.map((d) => (
          <View key={d.key} style={styles.barCol}>
            <View style={styles.barTrack}>
              <View
                style={[
                  styles.barFill,
                  { height: Math.max(3, Math.round((d.value / stats.maxDay) * 60)), backgroundColor: d.today ? GREEN : BLUE },
                ]}
              />
            </View>
            <Text style={styles.barLabel}>{d.label}</Text>
          </View>
        ))}
      </View>

      {stats.topArtists.length > 0 && (
        <View>
          <Text style={styles.statsSub}>Artistes les plus écoutés</Text>
          {stats.topArtists.map((a, i) => (
            <View key={a.name} style={styles.statLine}>
              <Text style={styles.statLineName} numberOfLines={1}>{i + 1}. {a.name}</Text>
              <Text style={styles.statLineVal}>{fmtDuration(a.sec)}</Text>
            </View>
          ))}
        </View>
      )}

      {stats.topTracks.length > 0 && (
        <View>
          <Text style={styles.statsSub}>Titres les plus écoutés</Text>
          {stats.topTracks.map((t, i) => (
            <View key={String(t.track.id)} style={styles.statLine}>
              <Text style={styles.statLineName} numberOfLines={1}>{i + 1}. {t.track.name}</Text>
              <Text style={styles.statLineVal}>{t.count}×</Text>
            </View>
          ))}
        </View>
      )}

      <TouchableOpacity
        style={styles.statsReset}
        onPress={() =>
          Alert.alert('Réinitialiser les stats', "Le temps d'écoute enregistré sera remis à zéro.", [
            { text: 'Annuler', style: 'cancel' },
            {
              text: 'Réinitialiser',
              style: 'destructive',
              onPress: () => {
                listenRef.current = { total: 0, days: {}, artists: {} };
                flushListen();
              },
            },
          ])
        }
      >
        <Text style={styles.statsResetText}>Réinitialiser</Text>
      </TouchableOpacity>
    </View>
  );

  const renderLibrary = () => (
    <ScrollView style={styles.scroll} contentContainerStyle={{ paddingBottom: 16 }}>
      <View style={styles.plHeader}>
        <Text style={[styles.sectionTitle, { marginTop: 14 }]}>Ta bibliothèque</Text>
        <TouchableOpacity
          onPress={() => {
            setPendingTrack(null);
            setNewPlName('');
            setCreatePlVisible(true);
          }}
        >
          <Ionicons name="add-circle" size={26} color={GREEN} />
        </TouchableOpacity>
      </View>

      <TouchableOpacity style={styles.trackRow} onPress={() => setListView({ type: 'liked' })}>
        <LinearGradient colors={LIKED_COLORS} style={[styles.cover, styles.coverPlaceholder]}>
          <Ionicons name="heart" size={22} color="#FFF" />
        </LinearGradient>
        <View style={styles.trackMeta}>
          <Text style={styles.trackTitle} numberOfLines={1}>Titres likés</Text>
          <Text style={styles.trackSub}>Playlist · {favorites.length} titre(s)</Text>
        </View>
        <Ionicons name="chevron-forward" size={18} color={MUTED} />
      </TouchableOpacity>

      {playlists.map((p, i) => (
        <TouchableOpacity key={p.id} style={styles.trackRow} onPress={() => setSelectedPlaylistId(p.id)}>
          <LinearGradient colors={PL_COLORS[i % PL_COLORS.length]} style={[styles.cover, styles.coverPlaceholder]}>
            <Ionicons name="musical-notes" size={20} color="#FFF" />
          </LinearGradient>
          <View style={styles.trackMeta}>
            <Text style={styles.trackTitle} numberOfLines={1}>{p.name}</Text>
            <Text style={styles.trackSub}>Playlist · {(p.tracks || []).length} titre(s)</Text>
          </View>
          <Ionicons name="chevron-forward" size={18} color={MUTED} />
        </TouchableOpacity>
      ))}

      <View style={{ height: 10 }} />
      {renderStats()}

      <Text style={[styles.sectionTitle, { marginTop: 18 }]}>Serveur Zenith</Text>
      <Text style={styles.trackSub}>Utilisé en ce moment : {serverUrl}</Text>
      <Text style={styles.statsSub}>Principal (lien Cloudflare : PVE + téléphone)</Text>
      <TextInput
        style={styles.srvInput}
        value={mainUrl}
        onChangeText={setMainUrl}
        autoCapitalize="none"
        autoCorrect={false}
        placeholder="https://musique.zenits.pp.ua"
        placeholderTextColor={MUTED}
      />
      <Text style={styles.statsSub}>Secours (facultatif)</Text>
      <TextInput
        style={styles.srvInput}
        value={backupUrl}
        onChangeText={setBackupUrl}
        autoCapitalize="none"
        autoCorrect={false}
        placeholder="http://192.168.0.XX:3000"
        placeholderTextColor={MUTED}
      />
      <Text style={styles.sectionTitle}>Accès</Text>
      {!credsOk ? (
        <Text style={[styles.trackSub, { color: '#ff6b6b' }]}>
          Identifiants manquants : renseigne la clé du serveur ci-dessous.
        </Text>
      ) : null}
      <Text style={styles.statsSub}>Clé du serveur</Text>
      <TextInput
        style={styles.srvInput}
        value={keyIn}
        onChangeText={setKeyIn}
        autoCapitalize="none"
        autoCorrect={false}
        secureTextEntry
        placeholder="clé (ZENITH_KEY)"
        placeholderTextColor={MUTED}
      />
      <Text style={styles.statsSub}>Cloudflare Access : Client ID</Text>
      <TextInput
        style={styles.srvInput}
        value={cfIdIn}
        onChangeText={setCfIdIn}
        autoCapitalize="none"
        autoCorrect={false}
        placeholder="xxxx.access"
        placeholderTextColor={MUTED}
      />
      <Text style={styles.statsSub}>Cloudflare Access : Client Secret</Text>
      <TextInput
        style={styles.srvInput}
        value={cfSecretIn}
        onChangeText={setCfSecretIn}
        autoCapitalize="none"
        autoCorrect={false}
        secureTextEntry
        placeholder="secret"
        placeholderTextColor={MUTED}
      />
      <TouchableOpacity style={styles.saveBtn} onPress={testConnection} disabled={testing}>
        <Text style={styles.saveBtnText}>{testing ? 'Test en cours…' : 'Tester la connexion'}</Text>
      </TouchableOpacity>
      {testMsg ? <Text style={styles.trackSub}>{testMsg}</Text> : null}
      <TouchableOpacity
        style={styles.saveBtn}
        onPress={async () => {
          addrRef.current = { main: mainUrl, backup: backupUrl };
          setKnownOrigins(mainUrl, backupUrl);
          creds.key = keyIn.trim();
          creds.id = cfIdIn.trim();
          creds.secret = cfSecretIn.trim();
          await AsyncStorage.multiSet([
            ['zenith_srv', mainUrl], ['zenith_srv2', backupUrl],
            ['zenith_key', creds.key], ['zenith_cfid', creds.id], ['zenith_cfsecret', creds.secret],
          ]);
          await loadServerData();
          Alert.alert('Enregistré', 'Adresses et identifiants mis à jour.');
        }}
      >
        <Text style={styles.saveBtnText}>Enregistrer et recharger</Text>
      </TouchableOpacity>
      <TouchableOpacity style={styles.dangerBtn} onPress={clearServerLibrary}>
        <Ionicons name="trash-outline" size={16} color="#ff6b6b" />
        <Text style={styles.dangerBtnText}>Vider la bibliothèque du serveur</Text>
      </TouchableOpacity>
    </ScrollView>
  );

  // Teste les valeurs saisies (même non enregistrées) : Cloudflare d'abord, puis la clé du serveur
  const testConnection = async () => {
    const base = cleanUrl(mainUrl) || ZENITH_SERVER;
    const c = { key: keyIn.trim(), id: cfIdIn.trim(), secret: cfSecretIn.trim() };
    if (!c.key) { setTestMsg('Identifiants manquants : la clé est vide.'); return; }
    const h = buildAuthHeaders(c);
    const call = async (path) => {
      const ctl = new AbortController();
      const t = setTimeout(() => ctl.abort(), 8000);
      try { return await fetch(base + path, { headers: h, signal: ctl.signal }); } finally { clearTimeout(t); }
    };
    setTesting(true);
    setTestMsg('');
    try {
      let r;
      try { r = await call('/health'); } catch (e) { setTestMsg('Serveur injoignable (réseau ou adresse).'); return; }
      let ok = false;
      if (r.ok) { try { const j = await r.json(); ok = j && j.status === 'ok'; } catch (e) {} }
      if (!ok) {
        setTestMsg(`Refusé par Cloudflare (${r.status}) : vérifie le Client ID, le Secret et la clé.`);
        return;
      }
      // Cette route n'existe pas : 401 = clé refusée par le serveur, 404 = clé acceptée
      const r2 = await call('/stream/test-connexion');
      if (r2.status === 401) setTestMsg('Clé refusée par le serveur.');
      else if (r2.status === 403) setTestMsg('Refusé par Cloudflare (403) : vérifie la clé et les jetons.');
      else setTestMsg('OK : connexion et identifiants valides.');
    } finally {
      setTesting(false);
    }
  };

  const renderBody = () => {
    if (albumView) return renderAlbumView();
    if (artistView) return renderArtistView();
    if (listView) return renderListDetail();
    if (activePlaylist) return renderPlaylistDetail();
    if (tab === 'home') return renderHome();
    if (tab === 'search') return renderSearch();
    if (tab === 'albums') return renderAlbums();
    return renderLibrary();
  };

  return (
    <View style={[styles.container, { paddingTop: insets.top, paddingLeft: insets.left, paddingRight: insets.right }]}>
      <StatusBar barStyle="light-content" backgroundColor={BG} />

      <View style={styles.topBar}>
        <View style={styles.avatar}><Text style={styles.avatarText}>Z</Text></View>
        <Text style={styles.brand} numberOfLines={1}>
          {{ home: 'Accueil', search: 'Rechercher', albums: 'Albums', library: 'Bibliothèque' }[tab] || 'Zenith'}
        </Text>
        <Text style={styles.ver}>ZENITH {APP_VERSION}</Text>
      </View>

      <View style={styles.flex1}>{renderBody()}</View>

      {currentTrack && (
        <TouchableOpacity activeOpacity={0.9} style={styles.miniPlayer} onPress={() => setPlayerModalVisible(true)}>
          {currentTrack.image ? (
            <Image source={{ uri: currentTrack.image }} style={styles.miniCover} />
          ) : (
            <View style={[styles.miniCover, styles.coverPlaceholder]}>
              <Ionicons name="musical-note" size={18} color="#FFF" />
            </View>
          )}
          <View style={{ flex: 1, marginHorizontal: 10 }}>
            <Text style={styles.trackTitle} numberOfLines={1}>{currentTrack.name}</Text>
            <Text style={styles.trackSub} numberOfLines={1}>
              {currentTrack.artist_name} · {fmtTime(positionSec)} / {fmtTime(durationSec)}
            </Text>
          </View>
          <TouchableOpacity onPress={() => toggleFavorite(currentTrack)} style={styles.iconBtn}>
            <Ionicons name={isFav(currentTrack) ? 'heart' : 'heart-outline'} size={24} color={isFav(currentTrack) ? GREEN : '#FFF'} />
          </TouchableOpacity>
          <TouchableOpacity onPress={togglePlayPause} style={styles.iconBtn}>
            <Ionicons name={isPlaying ? 'pause' : 'play'} size={30} color="#FFF" />
          </TouchableOpacity>
          <TouchableOpacity onPress={nextTrack} style={styles.iconBtn}>
            <Ionicons name="play-skip-forward" size={24} color="#FFF" />
          </TouchableOpacity>
          <View style={styles.miniProgressTrack} pointerEvents="none">
            <View style={[styles.miniProgressFill, { width: (durationSec > 0 ? Math.min(100, (positionSec / durationSec) * 100) : 0) + '%' }]} />
          </View>
        </TouchableOpacity>
      )}

      <View style={[styles.navBar, { paddingBottom: 8 + insets.bottom }]}>
        {[
          { key: 'home', label: 'Accueil', icon: 'home', iconOff: 'home-outline' },
          { key: 'search', label: 'Rechercher', icon: 'search', iconOff: 'search-outline' },
          { key: 'albums', label: 'Albums', icon: 'disc', iconOff: 'disc-outline' },
          { key: 'library', label: 'Bibliothèque', icon: 'library', iconOff: 'library-outline' },
        ].map((item) => {
          const active = tab === item.key;
          return (
            <TouchableOpacity
              key={item.key}
              style={styles.navItem}
              onPress={() => {
                setAlbumView(null);
                setArtistView(null);
                setListView(null);
                setSelectedPlaylistId(null);
                setTab(item.key);
              }}
            >
              <Ionicons name={active ? item.icon : item.iconOff} size={24} color={active ? '#FFF' : MUTED} />
              <Text style={[styles.navLabel, active && { color: '#FFF' }]} numberOfLines={1} adjustsFontSizeToFit>{item.label}</Text>
            </TouchableOpacity>
          );
        })}
      </View>

      <Modal
        visible={playerModalVisible}
        animationType="slide"
        statusBarTranslucent
        navigationBarTranslucent
        onRequestClose={() => setPlayerModalVisible(false)}
      >
        <View
          style={[styles.modalBg, {
            paddingTop: insets.top, paddingBottom: insets.bottom,
            paddingLeft: insets.left, paddingRight: insets.right,
          }]}
        >
          <View style={styles.modalTop}>
            <TouchableOpacity onPress={() => setPlayerModalVisible(false)}>
              <Ionicons name="chevron-down" size={28} color="#FFF" />
            </TouchableOpacity>
            <Text style={styles.modalHeaderTitle}>Lecture en cours</Text>
            <TouchableOpacity onPress={() => currentTrack && toggleFavorite(currentTrack)}>
              <Ionicons
                name={isFav(currentTrack) ? 'heart' : 'heart-outline'}
                size={24}
                color={isFav(currentTrack) ? GREEN : '#FFF'}
              />
            </TouchableOpacity>
          </View>

          {currentTrack && (
            <ScrollView style={styles.flex1} contentContainerStyle={styles.modalBody}>
              {currentTrack.image ? (
                <Image source={{ uri: currentTrack.image }} style={[styles.bigArt, { width: bigArtSize, height: bigArtSize }]} />
              ) : (
                <View style={[styles.bigArt, styles.coverPlaceholder, { width: bigArtSize, height: bigArtSize }]}>
                  <Ionicons name="musical-notes" size={64} color={MUTED} />
                </View>
              )}
              <View style={styles.bigTitleRow}>
                <View style={{ flex: 1 }}>
                  <Text style={styles.bigTitle} numberOfLines={2}>{currentTrack.name}</Text>
                  <Text style={styles.bigArtist} numberOfLines={1}>{currentTrack.artist_name}</Text>
                </View>
                <TouchableOpacity onPress={() => toggleFavorite(currentTrack)} style={styles.iconBtn}>
                  <Ionicons name={isFav(currentTrack) ? 'heart' : 'heart-outline'} size={28} color={isFav(currentTrack) ? GREEN : '#FFF'} />
                </TouchableOpacity>
              </View>
              <View
                style={styles.seekWrap}
                onStartShouldSetResponder={() => true}
                onResponderRelease={(ev) => {
                  try {
                    const w = seekWidth.current;
                    if (!w || !(durationSec > 0)) return;
                    const t = Math.max(0, Math.min(durationSec, (ev.nativeEvent.locationX / w) * durationSec));
                    engine.seekTo(t);
                    setPositionSec(t);
                  } catch (e) {}
                }}
                onLayout={(ev) => { seekWidth.current = ev.nativeEvent.layout.width; }}
              >
                <View style={styles.seekTrack} pointerEvents="none">
                  <View style={[styles.seekFill, { width: (durationSec > 0 ? Math.min(100, (positionSec / durationSec) * 100) : 0) + '%' }]} />
                </View>
              </View>
              <View style={styles.seekTimes}>
                <Text style={styles.trackSub}>{fmtTime(positionSec)}</Text>
                <Text style={styles.trackSub}>{fmtTime(durationSec)}</Text>
              </View>

              <View style={styles.controlsRow}>
                <TouchableOpacity onPress={prevTrack} style={styles.ctrlBtn}>
                  <Ionicons name="play-skip-back" size={30} color="#FFF" />
                </TouchableOpacity>
                <TouchableOpacity onPress={togglePlayPause} style={styles.bigPlayBtn}>
                  <Ionicons name={isPlaying ? 'pause' : 'play'} size={34} color="#000" />
                </TouchableOpacity>
                <TouchableOpacity onPress={nextTrack} style={styles.ctrlBtn}>
                  <Ionicons name="play-skip-forward" size={30} color="#FFF" />
                </TouchableOpacity>
              </View>

              <TouchableOpacity
                style={[styles.radioBtn, radioOn && styles.radioBtnOn]}
                onPress={() => (radioOn ? stopRadio(true) : startRadio(currentTrack))}
              >
                <Ionicons name="sparkles" size={16} color={radioOn ? '#000' : GREEN} />
                <Text style={[styles.radioBtnText, radioOn && { color: '#000' }]} numberOfLines={1}>
                  {radioOn ? `Radio magique · ${radioGenre || '…'} (arrêter)` : 'Radio magique'}
                </Text>
              </TouchableOpacity>
              {radioOn && !!radioStatus && <Text style={styles.radioStatus} numberOfLines={2}>{radioStatus}</Text>}

              {queue.length > currentIndex + 1 && (
                <View style={styles.upNext}>
                  <Text style={styles.sectionTitle}>À suivre</Text>
                  {queue.slice(currentIndex + 1, currentIndex + 31).map((t, n) => {
                    const i = currentIndex + 1 + n;
                    return (
                      <View key={i + '-' + t.id} style={styles.trackRow}>
                        <TouchableOpacity style={styles.trackMain} onPress={() => playTrack(t, queue, i)}>
                          <View style={styles.trackMeta}>
                            <Text style={styles.trackTitle} numberOfLines={1}>{t.name || t.title}</Text>
                            <Text style={styles.trackSub} numberOfLines={1}>
                              {t.queued ? "File d'attente · " : t.radio ? 'Radio · ' : ''}{t.artist_name || t.artist || 'Inconnu'}
                            </Text>
                          </View>
                        </TouchableOpacity>
                        <TouchableOpacity onPress={() => removeFromQueue(i)} style={styles.iconBtn}>
                          <Ionicons name="close" size={20} color={MUTED} />
                        </TouchableOpacity>
                      </View>
                    );
                  })}
                </View>
              )}
            </ScrollView>
          )}
        </View>
      </Modal>

      <Modal visible={!!pickTrack} transparent animationType="fade" statusBarTranslucent navigationBarTranslucent onRequestClose={() => setPickTrack(null)}>
        <View style={styles.sheetBg}>
          <View style={styles.sheet}>
            <Text style={styles.sheetTitle} numberOfLines={1}>{(pickTrack && (pickTrack.name || pickTrack.title)) || 'Ajouter'}</Text>
            <ScrollView style={{ maxHeight: Math.min(280, height * 0.45) }}>
              <TouchableOpacity
                style={styles.sheetRow}
                onPress={() => {
                  addToQueue(pickTrack);
                  setPickTrack(null);
                }}
              >
                <Ionicons name="play-forward-circle" size={22} color={GREEN} />
                <Text style={styles.sheetRowText}>Ajouter à la file d'attente</Text>
              </TouchableOpacity>
              <TouchableOpacity
                style={styles.sheetRow}
                onPress={() => {
                  const seed = pickTrack;
                  setPickTrack(null);
                  playTrack(seed);
                  startRadio(seed);
                }}
              >
                <Ionicons name="sparkles" size={22} color={GREEN} />
                <Text style={styles.sheetRowText}>Radio magique à partir de ce titre</Text>
              </TouchableOpacity>
              <Text style={styles.sheetSection}>Ajouter à une playlist</Text>
              <TouchableOpacity
                style={styles.sheetRow}
                onPress={() => {
                  setPendingTrack(pickTrack);
                  setPickTrack(null);
                  setNewPlName('');
                  setCreatePlVisible(true);
                }}
              >
                <Ionicons name="add-circle" size={22} color={GREEN} />
                <Text style={styles.sheetRowText}>Nouvelle playlist</Text>
              </TouchableOpacity>
              {playlists.map((p) => (
                <TouchableOpacity
                  key={p.id}
                  style={styles.sheetRow}
                  onPress={() => {
                    addToPlaylist(p.id, pickTrack);
                    setPickTrack(null);
                  }}
                >
                  <Ionicons name="list" size={22} color={MUTED} />
                  <Text style={styles.sheetRowText} numberOfLines={1}>{p.name} ({(p.tracks || []).length})</Text>
                </TouchableOpacity>
              ))}
            </ScrollView>
            <TouchableOpacity style={styles.sheetCancel} onPress={() => setPickTrack(null)}>
              <Text style={styles.sheetCancelText}>Annuler</Text>
            </TouchableOpacity>
          </View>
        </View>
      </Modal>

      <Modal visible={createPlVisible} transparent animationType="fade" statusBarTranslucent navigationBarTranslucent onRequestClose={() => setCreatePlVisible(false)}>
        <View style={styles.sheetBg}>
          <View style={styles.sheet}>
            <Text style={styles.sheetTitle}>Nouvelle playlist</Text>
            <TextInput
              style={styles.sheetInput}
              value={newPlName}
              onChangeText={setNewPlName}
              placeholder="Nom de la playlist"
              placeholderTextColor={MUTED}
              autoFocus
              maxLength={60}
            />
            <View style={styles.sheetBtns}>
              <TouchableOpacity
                style={styles.sheetCancel}
                onPress={() => {
                  setCreatePlVisible(false);
                  setPendingTrack(null);
                }}
              >
                <Text style={styles.sheetCancelText}>Annuler</Text>
              </TouchableOpacity>
              <TouchableOpacity
                style={styles.sheetOk}
                onPress={() => {
                  createPlaylist(newPlName, pendingTrack);
                  setCreatePlVisible(false);
                  setPendingTrack(null);
                  setNewPlName('');
                }}
              >
                <Text style={styles.saveBtnText}>Créer</Text>
              </TouchableOpacity>
            </View>
          </View>
        </View>
      </Modal>
    </View>
  );
}

const styles = StyleSheet.create({
  container: { flex: 1, backgroundColor: BG },
  flex1: { flex: 1 },
  scroll: { flex: 1, paddingHorizontal: 14 },
  topBar: {
    flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between',
    paddingHorizontal: 14, paddingVertical: 10,
  },
  avatar: { width: 40, height: 40, borderRadius: 20, backgroundColor: '#B39DDB', alignItems: 'center', justifyContent: 'center', marginRight: 12 },
  avatarText: { color: '#1A1A1A', fontSize: 18, fontWeight: '800' },
  brand: { color: '#FFF', fontSize: 24, fontWeight: '800', flex: 1 },
  ver: { color: GREEN, fontSize: 11, fontWeight: '700' },
  greet: { color: '#FFF', fontSize: 26, fontWeight: '800', marginTop: 10, marginBottom: 12 },
  sectionHeader: {
    flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between',
    paddingHorizontal: 14, marginTop: 12, marginBottom: 8,
  },
  sectionTitle: { color: '#FFF', fontSize: 22, fontWeight: '800', marginBottom: 10, marginTop: 6 },
  trackRow: {
    flexDirection: 'row', alignItems: 'center', backgroundColor: 'transparent',
    borderRadius: 8, paddingVertical: 6, paddingHorizontal: 2, marginBottom: 4,
  },
  trackMain: { flexDirection: 'row', alignItems: 'center', flex: 1 },
  cover: { width: 52, height: 52, borderRadius: 4, backgroundColor: CARD2 },
  coverPlaceholder: { alignItems: 'center', justifyContent: 'center' },
  trackMeta: { flex: 1, marginLeft: 10, marginRight: 6 },
  trackTitle: { color: '#FFF', fontSize: 16, fontWeight: '500' },
  trackSub: { color: MUTED, fontSize: 13, marginTop: 2 },
  dlBtn: {
    backgroundColor: GREEN, width: 34, height: 34, borderRadius: 17,
    alignItems: 'center', justifyContent: 'center', marginHorizontal: 4,
  },
  iconBtn: { padding: 6 },
  dlBtnCompact: { width: 30, height: 30, borderRadius: 15, marginHorizontal: 2 },
  noSideMargin: { marginHorizontal: 0 },
  searchBox: {
    flexDirection: 'row', alignItems: 'center', backgroundColor: '#FFFFFF',
    borderRadius: 6, paddingHorizontal: 12, height: 48, margin: 14, marginBottom: 6,
  },
  searchInput: { flex: 1, color: '#121212', marginLeft: 10, fontSize: 16, fontWeight: '600' },
  browseCard: { width: '48.5%', height: 96, borderRadius: 8, marginBottom: 12, padding: 12, overflow: 'hidden' },
  browseText: { color: '#FFF', fontSize: 17, fontWeight: '800' },
  browseIcon: { position: 'absolute', right: 8, bottom: 6, transform: [{ rotate: '20deg' }] },
  miniProgressTrack: { position: 'absolute', left: 8, right: 8, bottom: 2, height: 2, backgroundColor: 'rgba(255,255,255,0.25)', borderRadius: 1 },
  miniProgressFill: { height: 2, backgroundColor: '#FFF', borderRadius: 1 },
  bigTitleRow: { flexDirection: 'row', alignItems: 'center', alignSelf: 'stretch', marginTop: 4 },
  seekWrap: { alignSelf: 'stretch', height: 28, justifyContent: 'center', marginTop: 8 },
  seekTrack: { height: 4, borderRadius: 2, backgroundColor: 'rgba(255,255,255,0.25)', overflow: 'hidden' },
  seekFill: { height: 4, backgroundColor: '#FFF' },
  seekTimes: { flexDirection: 'row', justifyContent: 'space-between', alignSelf: 'stretch' },
  errText: { color: '#ff6b6b', fontSize: 12, paddingHorizontal: 14, marginBottom: 6 },
  mutedText: { color: MUTED, fontSize: 13, marginVertical: 10, paddingHorizontal: 4 },
  albumCard: { backgroundColor: CARD, borderRadius: 12, padding: 10, marginBottom: 12 },
  albumGridCover: { width: '100%', aspectRatio: 1, borderRadius: 8, backgroundColor: CARD2, marginBottom: 8 },
  backRow: { flexDirection: 'row', alignItems: 'center', paddingHorizontal: 14, paddingTop: 10, marginBottom: 8 },
  backLabel: { color: '#FFF', fontSize: 14, fontWeight: '600', marginLeft: 6 },
  albumDetailHeader: {
    flexDirection: 'row', backgroundColor: CARD, borderRadius: 12,
    padding: 12, marginHorizontal: 14, marginBottom: 12,
  },
  albumBigCover: { width: 92, height: 92, borderRadius: 10, backgroundColor: CARD2 },
  albumBigTitle: { color: '#FFF', fontSize: 16, fontWeight: '700' },
  playAllBtn: {
    flexDirection: 'row', alignItems: 'center', backgroundColor: GREEN,
    alignSelf: 'flex-start', paddingHorizontal: 14, paddingVertical: 8, borderRadius: 20,
  },
  playAllLabel: { color: '#000', fontWeight: '700', fontSize: 12, marginLeft: 4, flexShrink: 1 },
  actBtn: { marginRight: 8, marginBottom: 6 },
  srvInput: {
    backgroundColor: CARD2, color: '#FFF', borderRadius: 10,
    paddingHorizontal: 12, height: 42, marginBottom: 10,
  },
  saveBtn: {
    backgroundColor: GREEN, borderRadius: 10, height: 42,
    alignItems: 'center', justifyContent: 'center', marginBottom: 16,
  },
  saveBtnText: { color: '#000', fontWeight: '700', fontSize: 14 },
  dangerBtn: {
    flexDirection: 'row', alignItems: 'center', justifyContent: 'center',
    borderWidth: 1, borderColor: '#ff6b6b', borderRadius: 10, height: 42, marginBottom: 16,
  },
  dangerBtnText: { color: '#ff6b6b', fontWeight: '700', fontSize: 13, marginLeft: 6 },
  miniPlayer: {
    marginHorizontal: 8, marginVertical: 4,
    flexDirection: 'row', alignItems: 'center', backgroundColor: '#5A2A2A',
    borderRadius: 8, paddingHorizontal: 8, paddingTop: 8, paddingBottom: 10,
  },
  miniCover: { width: 44, height: 44, borderRadius: 4, backgroundColor: CARD2 },
  playCircleIcon: {
    backgroundColor: GREEN, borderRadius: 16, padding: 5, overflow: 'hidden',
  },
  navBar: {
    flexDirection: 'row', backgroundColor: '#0A0A0A', paddingTop: 10, paddingVertical: 8,
  },
  navItem: { flex: 1, alignItems: 'center', justifyContent: 'center' },
  navLabel: { color: MUTED, fontSize: 11, marginTop: 3, fontWeight: '500' },
  modalBg: { flex: 1, backgroundColor: BG },
  modalTop: {
    flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between',
    paddingHorizontal: 16, paddingVertical: 12,
  },
  modalHeaderTitle: { color: '#FFF', fontSize: 15, fontWeight: '700' },
  modalBody: { flexGrow: 1, alignItems: 'center', justifyContent: 'center', paddingHorizontal: 24, paddingBottom: 16 },
  bigArt: { width: 260, height: 260, borderRadius: 8, backgroundColor: CARD2, marginBottom: 24 },
  bigTitle: { color: '#FFF', fontSize: 22, fontWeight: '800', textAlign: 'left' },
  bigArtist: { color: MUTED, fontSize: 16, marginTop: 2, marginBottom: 4, textAlign: 'left' },
  controlsRow: { flexDirection: 'row', alignItems: 'center', marginTop: 24 },
  ctrlBtn: { padding: 12 },
  bigPlayBtn: {
    width: 66, height: 66, borderRadius: 33, backgroundColor: GREEN,
    alignItems: 'center', justifyContent: 'center', marginHorizontal: 18,
  },
  plHeader: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between' },
  plActions: { flexDirection: 'row', alignItems: 'center', flexWrap: 'wrap', marginTop: 8 },
  plDeleteBtn: {
    marginLeft: 8, width: 30, height: 30, borderRadius: 15,
    backgroundColor: CARD2, alignItems: 'center', justifyContent: 'center',
  },
  tilesWrap: { flexDirection: 'row', flexWrap: 'wrap', justifyContent: 'space-between' },
  tile: {
    width: '48.5%', height: 56, flexDirection: 'row', alignItems: 'center',
    backgroundColor: CARD2, borderRadius: 4, marginBottom: 8, overflow: 'hidden',
  },
  tileArt: { width: 56, height: 56, alignItems: 'center', justifyContent: 'center' },
  tileText: { color: '#FFF', fontSize: 13, fontWeight: '700', flex: 1, marginHorizontal: 8 },
  mixCard: { width: 140, marginRight: 12 },
  mixArt: { width: 140, height: 140, borderRadius: 6, padding: 10, justifyContent: 'flex-end', marginBottom: 6 },
  mixTitle: { color: '#FFF', fontSize: 16, fontWeight: '800' },
  artistAvatar: { width: 48, height: 48, borderRadius: 24, alignItems: 'center', justifyContent: 'center' },
  artistInitial: { color: '#FFF', fontSize: 20, fontWeight: '800' },
  artistHead: { flexDirection: 'row', alignItems: 'center', marginTop: 4, marginBottom: 12 },
  artistCircle: { width: 96, height: 96, borderRadius: 48, alignItems: 'center', justifyContent: 'center' },
  artistBigInitial: { color: '#FFF', fontSize: 40, fontWeight: '800' },
  greetSub: { color: MUTED, fontSize: 12, marginTop: -8, marginBottom: 12 },
  statsCard: { backgroundColor: CARD, borderRadius: 12, padding: 14, marginTop: 6, marginBottom: 6 },
  statsTitle: { color: '#FFF', fontSize: 15, fontWeight: '800', marginBottom: 12 },
  statsRow: { flexDirection: 'row', justifyContent: 'space-between', marginBottom: 14 },
  statBox: { flex: 1, alignItems: 'center' },
  statValue: { color: GREEN, fontSize: 18, fontWeight: '800' },
  statLabel: { color: MUTED, fontSize: 11, marginTop: 2 },
  barsRow: { flexDirection: 'row', justifyContent: 'space-between', alignItems: 'flex-end', marginBottom: 14, paddingHorizontal: 6 },
  barCol: { alignItems: 'center', width: 30 },
  barTrack: { height: 60, width: 16, justifyContent: 'flex-end' },
  barFill: { width: '100%', borderRadius: 4 },
  barLabel: { color: MUTED, fontSize: 11, marginTop: 4 },
  statsSub: { color: '#FFF', fontSize: 13, fontWeight: '700', marginTop: 6, marginBottom: 6 },
  statLine: { flexDirection: 'row', justifyContent: 'space-between', paddingVertical: 4 },
  statLineName: { color: '#FFF', fontSize: 13, flex: 1, marginRight: 8 },
  statLineVal: { color: MUTED, fontSize: 12 },
  statsReset: { alignSelf: 'flex-end', marginTop: 10 },
  statsResetText: { color: '#ff6b6b', fontSize: 12, fontWeight: '700' },
  sheetBg: { flex: 1, backgroundColor: 'rgba(0,0,0,0.65)', justifyContent: 'center', paddingHorizontal: 24 },
  sheet: { backgroundColor: '#282828', borderRadius: 12, padding: 16 },
  sheetTitle: { color: '#FFF', fontSize: 16, fontWeight: '700', marginBottom: 12 },
  sheetRow: { flexDirection: 'row', alignItems: 'center', paddingVertical: 12 },
  sheetSection: { color: MUTED, fontSize: 12, fontWeight: '700', marginTop: 8 },
  radioBtn: {
    flexDirection: 'row', alignItems: 'center', justifyContent: 'center', alignSelf: 'center',
    borderWidth: 1, borderColor: GREEN, borderRadius: 18, paddingHorizontal: 16, paddingVertical: 8, marginTop: 20, maxWidth: '100%',
  },
  radioBtnOn: { backgroundColor: GREEN },
  radioBtnText: { color: GREEN, fontWeight: '700', fontSize: 13, marginLeft: 6, flexShrink: 1 },
  radioStatus: { color: MUTED, fontSize: 12, marginTop: 8, textAlign: 'center' },
  upNext: { alignSelf: 'stretch', marginTop: 24 },
  sheetRowText: { color: '#FFF', fontSize: 14, marginLeft: 12, flex: 1 },
  sheetInput: {
    backgroundColor: CARD2, color: '#FFF', borderRadius: 10,
    paddingHorizontal: 12, height: 44, marginBottom: 14,
  },
  sheetBtns: { flexDirection: 'row', justifyContent: 'flex-end', alignItems: 'center' },
  sheetCancel: { paddingVertical: 10, paddingHorizontal: 14, alignSelf: 'flex-end' },
  sheetCancelText: { color: MUTED, fontWeight: '700', fontSize: 14 },
  sheetOk: {
    backgroundColor: GREEN, borderRadius: 10, height: 40, paddingHorizontal: 22,
    alignItems: 'center', justifyContent: 'center', marginLeft: 6,
  },
});
