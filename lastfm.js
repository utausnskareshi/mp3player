/**
 * lastfm.js - Last.fm Scrobbling 連携モジュール
 *
 * 【概要】
 * Last.fm の Audioscrobbler API (v2.0) と通信し、再生履歴を
 * Last.fm アカウントへ Scrobble する機能を提供する。
 *
 * 【主要クラス】
 * - LastFmClient: API 呼び出し・署名生成・セッション管理
 * - ScrobbleQueue: IndexedDB を利用したオフラインキュー
 * - ScrobbleManager: 再生イベントと連動した Scrobble 制御
 *
 * 【仕様の要点（Last.fm 公式）】
 * エンドポイント: https://ws.audioscrobbler.com/2.0/
 * 認証方式: auth.getMobileSession（username + password → session key）
 * 署名: パラメータをキー名のアルファベット順に並べ、
 *       "key1value1key2value2..." + api_secret の MD5 を api_sig に付与
 *       （format パラメータは署名対象外）
 * Scrobble 条件:
 *   - 曲の長さが 30 秒以上
 *   - 再生時間が 曲全体の 50% 以上、または 4 分以上
 *   - track.updateNowPlaying を再生開始時に送信（任意）
 *   - 条件を満たしたら track.scrobble を送信
 *
 * 【本モジュールの独立性】
 * app.js や他のプレイヤー実装に依存しないよう設計。
 * ScrobbleManager のコールバック呼び出しで連携する。
 */

// ============================================================
// MD5 実装（Last.fm API 署名に必要）
//
// 【実装の根拠】
// Last.fm の署名は api_sig = MD5(sortedParamsConcat + api_secret)。
// 外部ライブラリを追加せず、純JSでコンパクトに実装する。
// 入力は UTF-8 エンコードした文字列として扱う。
//
// 【アルゴリズム概要（RFC 1321）】
// 1) 入力をビット列として 1bit を追加、448 mod 512 までパディング
// 2) 末尾に元ビット長（64bit）を追加
// 3) 16 の 32bit 語ごとに 4 ラウンド（各16ステップ）計64ステップ処理
// ============================================================

/**
 * 32bit の左ローテート。
 * JavaScript の >>> は論理右シフト、<< は左シフト。
 * @param {number} x - 32bit 整数
 * @param {number} n - ローテートビット数
 * @returns {number}
 */
function _rotl32(x, n) {
  return ((x << n) | (x >>> (32 - n))) >>> 0;
}

// ラウンドごとのシフト量（RFC 1321）。MD5 の全呼び出しで共通なので
// ファイルスコープで1度だけ定義し、毎呼び出しで再生成しないようにする。
const _MD5_S = Object.freeze([
  7, 12, 17, 22,  7, 12, 17, 22,  7, 12, 17, 22,  7, 12, 17, 22,
  5,  9, 14, 20,  5,  9, 14, 20,  5,  9, 14, 20,  5,  9, 14, 20,
  4, 11, 16, 23,  4, 11, 16, 23,  4, 11, 16, 23,  4, 11, 16, 23,
  6, 10, 15, 21,  6, 10, 15, 21,  6, 10, 15, 21,  6, 10, 15, 21,
]);

// ラウンド定数 K[i] = floor(2^32 * |sin(i + 1)|)。
// 決定的な値なのでモジュール読み込み時に一度だけ計算する。
const _MD5_K = (() => {
  const K = new Uint32Array(64);
  for (let i = 0; i < 64; i++) {
    K[i] = Math.floor(Math.abs(Math.sin(i + 1)) * 0x100000000) >>> 0;
  }
  return K;
})();

/**
 * 文字列を MD5 ハッシュ化する（16進小文字 32 桁）。
 * @param {string} str - 入力文字列（UTF-8 として扱う）
 * @returns {string}
 */
function md5(str) {
  // 文字列を UTF-8 バイト列に変換
  const bytes = new TextEncoder().encode(str);
  const bitLen = bytes.length * 8;

  // パディング後の長さ（bytes 単位）を計算
  // 末尾に 0x80 を追加し、長さが 56 (mod 64) になるまで 0x00 で埋め、
  // 最後の 8 バイトで元ビット長（little-endian 64bit）を付加する
  const padLen = (bytes.length % 64 < 56)
    ? 56 - (bytes.length % 64)
    : 120 - (bytes.length % 64);
  const padded = new Uint8Array(bytes.length + padLen + 8);
  padded.set(bytes);
  padded[bytes.length] = 0x80;
  // 元ビット長を little-endian 64bit で末尾に書き込む
  // ビット長は 2^32 を超えないと想定（MP3 メタ値の短文字列）
  const dv = new DataView(padded.buffer);
  dv.setUint32(padded.length - 8, bitLen >>> 0, true);
  dv.setUint32(padded.length - 4, Math.floor(bitLen / 0x100000000) >>> 0, true);

  // 初期ハッシュ値（リトルエンドイアン表現）
  let a0 = 0x67452301;
  let b0 = 0xefcdab89;
  let c0 = 0x98badcfe;
  let d0 = 0x10325476;

  // 共有テーブルを参照（毎呼び出しでの再生成を避ける）
  const S = _MD5_S;
  const K = _MD5_K;

  // 512bit (64 バイト) 単位で処理
  for (let offset = 0; offset < padded.length; offset += 64) {
    // M[0..15]: 16 個の 32bit 語（little-endian）
    const M = new Uint32Array(16);
    for (let i = 0; i < 16; i++) {
      M[i] = dv.getUint32(offset + i * 4, true);
    }

    let A = a0, B = b0, C = c0, D = d0;

    for (let i = 0; i < 64; i++) {
      let F, g;
      if (i < 16) {
        F = (B & C) | (~B & D);
        g = i;
      } else if (i < 32) {
        F = (D & B) | (~D & C);
        g = (5 * i + 1) % 16;
      } else if (i < 48) {
        F = B ^ C ^ D;
        g = (3 * i + 5) % 16;
      } else {
        F = C ^ (B | ~D);
        g = (7 * i) % 16;
      }
      F = (F + A + K[i] + M[g]) >>> 0;
      A = D;
      D = C;
      C = B;
      B = (B + _rotl32(F, S[i])) >>> 0;
    }

    a0 = (a0 + A) >>> 0;
    b0 = (b0 + B) >>> 0;
    c0 = (c0 + C) >>> 0;
    d0 = (d0 + D) >>> 0;
  }

  // 最終結果を little-endian バイト列として 16進表記化
  const out = new Uint8Array(16);
  const outDv = new DataView(out.buffer);
  outDv.setUint32(0,  a0, true);
  outDv.setUint32(4,  b0, true);
  outDv.setUint32(8,  c0, true);
  outDv.setUint32(12, d0, true);

  let hex = '';
  for (let i = 0; i < 16; i++) {
    hex += out[i].toString(16).padStart(2, '0');
  }
  return hex;
}

// ============================================================
// LastFmClient: Last.fm API クライアント
// ============================================================

/**
 * Last.fm API との通信を担当するクラス。
 * API キー・シークレット・セッションキー・ユーザー名は
 * localStorage に保存され、ページリロード後も維持される。
 */
class LastFmClient {
  /** @type {string} API エンドポイント */
  static API_ROOT = 'https://ws.audioscrobbler.com/2.0/';
  /** @type {string} localStorage に保存する際のキー */
  static STORAGE_KEY = 'lastfm_session_v1';

  constructor() {
    /** @type {string|null} Last.fm API key（アカウント作成時に発行） */
    this.apiKey = null;
    /** @type {string|null} Last.fm API secret（署名生成に必須、外部流出厳禁） */
    this.apiSecret = null;
    /** @type {string|null} 認証済みセッションキー（失効しない限り永続） */
    this.sessionKey = null;
    /** @type {string|null} Last.fm ユーザー名 */
    this.username = null;

    // 保存済みセッションがあれば復元
    this._loadSession();
  }

  /**
   * localStorage から保存済みセッション情報を読み込む。
   */
  _loadSession() {
    try {
      const raw = localStorage.getItem(LastFmClient.STORAGE_KEY);
      if (!raw) return;
      const obj = JSON.parse(raw);
      this.apiKey = obj.apiKey || null;
      this.apiSecret = obj.apiSecret || null;
      this.sessionKey = obj.sessionKey || null;
      this.username = obj.username || null;
    } catch (err) {
      console.warn('Last.fm セッション復元失敗:', err);
    }
  }

  /**
   * 現在のセッション情報を localStorage に保存する。
   * API secret も含めて保存する点に注意
   * （Mobile Auth 以外の API 呼び出しでも署名が必要になるため）。
   */
  _saveSession() {
    const obj = {
      apiKey: this.apiKey,
      apiSecret: this.apiSecret,
      sessionKey: this.sessionKey,
      username: this.username,
    };
    localStorage.setItem(LastFmClient.STORAGE_KEY, JSON.stringify(obj));
  }

  /**
   * ログイン済みか（scrobble 可能な状態か）を判定する。
   * @returns {boolean}
   */
  isAuthenticated() {
    return !!(this.apiKey && this.apiSecret && this.sessionKey);
  }

  /**
   * Last.fm 署名（api_sig）を計算する。
   * 手順:
   *   1) format と api_sig 以外の全パラメータをキー名でアルファベット順ソート
   *   2) "key1value1key2value2..." と連結（セパレータなし）
   *   3) 末尾に api_secret を連結
   *   4) MD5 ハッシュ化（小文字16進32桁）
   * @param {Record<string, string>} params - 送信パラメータ
   * @returns {string} 署名（api_sig）
   */
  _sign(params) {
    const keys = Object.keys(params)
      .filter(k => k !== 'format' && k !== 'api_sig' && params[k] !== undefined && params[k] !== null)
      .sort();
    let concat = '';
    for (const k of keys) {
      concat += k + String(params[k]);
    }
    concat += this.apiSecret;
    return md5(concat);
  }

  /**
   * Last.fm API へリクエストを送信する汎用メソッド。
   * 書き込み系（auth.getMobileSession / track.scrobble / track.updateNowPlaying）は
   * POST + application/x-www-form-urlencoded を使用するのが公式推奨。
   * @param {Record<string, string|number>} params - 送信パラメータ（method を含む）
   * @param {'GET'|'POST'} method - HTTP メソッド
   * @returns {Promise<object>} JSON レスポンス
   */
  async request(params, method = 'POST') {
    // format=json を強制（デフォルトは XML）
    const payload = { ...params, format: 'json' };
    // 数値等を文字列化（署名計算と URL エンコードのため）
    for (const k of Object.keys(payload)) {
      if (payload[k] === undefined || payload[k] === null) {
        delete payload[k];
      } else {
        payload[k] = String(payload[k]);
      }
    }
    // 署名（format は署名対象外）
    payload.api_sig = this._sign(payload);

    // URL エンコード
    const body = new URLSearchParams(payload).toString();

    let res;
    if (method === 'GET') {
      res = await fetch(`${LastFmClient.API_ROOT}?${body}`, { method: 'GET' });
    } else {
      res = await fetch(LastFmClient.API_ROOT, {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body,
      });
    }

    // Last.fm は HTTP 200 でもエラー JSON を返すケースがあるため内容を確認
    const text = await res.text();
    let json;
    try {
      json = JSON.parse(text);
    } catch (err) {
      throw new Error(`Last.fm 応答の JSON 解析失敗: ${text.slice(0, 200)}`);
    }

    // API エラーは { error: <code>, message: "..." } の形式
    if (json && json.error) {
      const e = new Error(`Last.fm APIエラー (${json.error}): ${json.message || 'unknown'}`);
      e.code = json.error;
      throw e;
    }
    if (!res.ok) {
      throw new Error(`Last.fm HTTP ${res.status}: ${text.slice(0, 200)}`);
    }
    return json;
  }

  /**
   * ユーザー認証を行い、セッションキーを取得する。
   * auth.getMobileSession を使用する（ネイティブアプリ向け認証フロー）。
   * password は MD5 で保存可能だが、Last.fm は平文パラメータを受け付ける
   * ため、そのまま POST し、レスポンスから session key を得て即破棄する。
   * @param {{apiKey: string, apiSecret: string, username: string, password: string}} creds
   * @returns {Promise<{name: string, key: string}>} 認証成功時の情報
   */
  async authenticate({ apiKey, apiSecret, username, password }) {
    // 認証リクエストのために一時的に保持
    this.apiKey = apiKey;
    this.apiSecret = apiSecret;

    const res = await this.request({
      method: 'auth.getMobileSession',
      api_key: apiKey,
      username,
      password,
    }, 'POST');

    // 期待されるレスポンス: { session: { name, key, subscriber } }
    if (!res.session || !res.session.key) {
      throw new Error('Last.fm: セッションキーの取得に失敗しました');
    }

    this.sessionKey = res.session.key;
    this.username = res.session.name || username;
    this._saveSession();

    return { name: this.username, key: this.sessionKey };
  }

  /**
   * ログアウト（セッション情報を破棄）。
   */
  logout() {
    this.apiKey = null;
    this.apiSecret = null;
    this.sessionKey = null;
    this.username = null;
    localStorage.removeItem(LastFmClient.STORAGE_KEY);
  }

  /**
   * Scrobble/NowPlaying 用のオプションフィールド（album, albumArtist,
   * trackNumber, duration, mbid）を params に詰める共通ヘルパ。
   *
   * 【配列キー対応】
   * Last.fm のバッチ API は `album[0]`, `album[1]` のように
   * キーにインデックスを含める表記を使う。keySuffix にそのインデックス
   * 部分（例: "[0]"）を渡すと配列キー形式で追加する。単発の場合は空文字を渡す。
   *
   * @param {object} params - 追加先のパラメータオブジェクト
   * @param {object} entry - 元データ（album, albumArtist, trackNumber, duration, mbid）
   * @param {string} [keySuffix=''] - キー末尾の接尾辞（例: "", "[0]"）
   * @private
   */
  _attachOptionalParams(params, entry, keySuffix = '') {
    if (entry.album)       params[`album${keySuffix}`]       = entry.album;
    if (entry.albumArtist) params[`albumArtist${keySuffix}`] = entry.albumArtist;
    if (entry.trackNumber) params[`trackNumber${keySuffix}`] = entry.trackNumber;
    if (entry.duration)    params[`duration${keySuffix}`]    = Math.round(entry.duration);
    if (entry.mbid)        params[`mbid${keySuffix}`]        = entry.mbid;
  }

  /**
   * 現在再生中の曲を Last.fm の "Now Playing" として送信する。
   * オンライン時のみ意味を持つ（キュー対象外）。
   * @param {object} info - スクロブル情報（artist, track 必須）
   * @returns {Promise<object>}
   */
  async updateNowPlaying(info) {
    if (!this.isAuthenticated()) throw new Error('未認証です');
    const params = {
      method: 'track.updateNowPlaying',
      api_key: this.apiKey,
      sk: this.sessionKey,
      artist: info.artist,
      track: info.track,
    };
    this._attachOptionalParams(params, info);
    return this.request(params, 'POST');
  }

  /**
   * 単一の Scrobble を Last.fm に送信する。
   * @param {object} entry - スクロブル情報（artist, track, timestamp 必須）
   * @returns {Promise<object>}
   */
  async scrobbleOne(entry) {
    if (!this.isAuthenticated()) throw new Error('未認証です');
    const params = {
      method: 'track.scrobble',
      api_key: this.apiKey,
      sk: this.sessionKey,
      artist: entry.artist,
      track: entry.track,
      timestamp: entry.timestamp,
    };
    this._attachOptionalParams(params, entry);
    return this.request(params, 'POST');
  }

  /**
   * 複数 Scrobble をバッチ送信する（最大 50 件/リクエスト）。
   * Last.fm は artist[0], track[0], timestamp[0], artist[1], ... の
   * 配列インデックス表記を受け付ける。
   * @param {Array<object>} entries - スクロブル情報の配列
   * @returns {Promise<object>}
   */
  async scrobbleBatch(entries) {
    if (!this.isAuthenticated()) throw new Error('未認証です');
    if (!entries || entries.length === 0) return null;
    const params = {
      method: 'track.scrobble',
      api_key: this.apiKey,
      sk: this.sessionKey,
    };
    entries.forEach((e, i) => {
      params[`artist[${i}]`] = e.artist;
      params[`track[${i}]`]  = e.track;
      params[`timestamp[${i}]`] = e.timestamp;
      this._attachOptionalParams(params, e, `[${i}]`);
    });
    return this.request(params, 'POST');
  }
}

// ============================================================
// ScrobbleQueue: IndexedDB によるオフラインキュー
//
// 【設計意図】
// オフライン再生時に Scrobble 送信できない場合、情報を IndexedDB に
// 永続化し、オンライン復帰時にまとめて送信する。
// ページを閉じてもキューが失われないよう localStorage ではなく
// IndexedDB を採用。MP3 本体を格納する MusicStore とは
// 独立した DB を使用し、互いのスキーマ変更の影響を受けないようにする。
// ============================================================

class ScrobbleQueue {
  /** @type {string} Last.fm 専用 DB 名（MusicStore とは分離） */
  static DB_NAME = 'pwa-mp3-player-lastfm';
  /** @type {number} DB バージョン */
  static DB_VERSION = 1;
  /** @type {string} オブジェクトストア名 */
  static STORE_NAME = 'scrobble_queue';

  constructor() {
    /** @type {IDBDatabase|null} */
    this.db = null;
  }

  /**
   * 独立した IndexedDB を開き、scrobble_queue ストアを作成する。
   * @returns {Promise<void>}
   */
  async init() {
    return new Promise((resolve, reject) => {
      const req = indexedDB.open(ScrobbleQueue.DB_NAME, ScrobbleQueue.DB_VERSION);
      req.onupgradeneeded = (event) => {
        const db = event.target.result;
        if (!db.objectStoreNames.contains(ScrobbleQueue.STORE_NAME)) {
          const s = db.createObjectStore(ScrobbleQueue.STORE_NAME, {
            keyPath: 'id',
            autoIncrement: true,
          });
          s.createIndex('timestamp', 'timestamp', { unique: false });
        }
      };
      req.onsuccess = (event) => {
        this.db = event.target.result;
        resolve();
      };
      req.onerror = (event) =>
        reject(new Error(`ScrobbleQueue 初期化エラー: ${event.target.error}`));
      req.onblocked = () =>
        reject(new Error('ScrobbleQueue 初期化がブロックされました（他タブが古い DB を掴んでいる可能性）'));
    });
  }

  /**
   * キューにスクロブル情報を追加する。
   * @param {object} entry - { artist, track, timestamp, album?, ... }
   * @returns {Promise<number>} 採番されたID
   */
  async enqueue(entry) {
    return new Promise((resolve, reject) => {
      const tx = this.db.transaction(ScrobbleQueue.STORE_NAME, 'readwrite');
      const store = tx.objectStore(ScrobbleQueue.STORE_NAME);
      const req = store.add({ ...entry, queuedAt: Date.now() });
      req.onsuccess = () => resolve(req.result);
      req.onerror = (e) => reject(new Error(`キュー追加失敗: ${e.target.error}`));
    });
  }

  /**
   * キューの全エントリを時刻昇順で取得する。
   * @returns {Promise<Array<object>>}
   */
  async getAll() {
    return new Promise((resolve, reject) => {
      const tx = this.db.transaction(ScrobbleQueue.STORE_NAME, 'readonly');
      const store = tx.objectStore(ScrobbleQueue.STORE_NAME);
      const req = store.getAll();
      req.onsuccess = (e) => {
        const arr = e.target.result || [];
        arr.sort((a, b) => (a.timestamp || 0) - (b.timestamp || 0));
        resolve(arr);
      };
      req.onerror = (e) => reject(new Error(`キュー取得失敗: ${e.target.error}`));
    });
  }

  /**
   * 指定ID群を一括削除する。
   * @param {Array<number>} ids
   * @returns {Promise<void>}
   */
  async deleteMany(ids) {
    return new Promise((resolve, reject) => {
      const tx = this.db.transaction(ScrobbleQueue.STORE_NAME, 'readwrite');
      const store = tx.objectStore(ScrobbleQueue.STORE_NAME);
      for (const id of ids) store.delete(id);
      tx.oncomplete = () => resolve();
      tx.onerror = (e) => reject(new Error(`キュー削除失敗: ${e.target.error}`));
    });
  }

  /**
   * キュー全体を空にする。
   * @returns {Promise<void>}
   */
  async clear() {
    return new Promise((resolve, reject) => {
      const tx = this.db.transaction(ScrobbleQueue.STORE_NAME, 'readwrite');
      const store = tx.objectStore(ScrobbleQueue.STORE_NAME);
      const req = store.clear();
      req.onsuccess = () => resolve();
      req.onerror = (e) => reject(new Error(`キュークリア失敗: ${e.target.error}`));
    });
  }

  /** キューの件数 */
  async count() {
    return new Promise((resolve, reject) => {
      const tx = this.db.transaction(ScrobbleQueue.STORE_NAME, 'readonly');
      const store = tx.objectStore(ScrobbleQueue.STORE_NAME);
      const req = store.count();
      req.onsuccess = () => resolve(req.result);
      req.onerror = (e) => reject(new Error(`キュー件数取得失敗: ${e.target.error}`));
    });
  }
}

// ============================================================
// ScrobbleManager: 再生イベントと Last.fm API をつなぐ統合層
//
// 【役割】
// - 再生開始時に Now Playing 更新（オンライン時のみ）
// - 再生位置が Scrobble 条件を満たしたら登録
// - オンライン: 直接 Scrobble 送信（失敗時はキューに退避）
// - オフライン: キューに蓄積し、online イベントで自動フラッシュ
// ============================================================

class ScrobbleManager {
  /**
   * @param {LastFmClient} client - API クライアント
   * @param {ScrobbleQueue} queue - オフラインキュー
   */
  constructor(client, queue) {
    /** @type {LastFmClient} */
    this.client = client;
    /** @type {ScrobbleQueue} */
    this.queue = queue;

    /** @type {object|null} 現在再生中トラックのメタ情報 */
    this.currentTrack = null;
    /** @type {number|null} 再生開始の UNIX タイムスタンプ（秒） */
    this.playStartTs = null;
    /** @type {boolean} 現在のトラックが既に登録済みか（重複防止） */
    this.currentScrobbled = false;
    /** @type {boolean} 現在のトラックで Now Playing 送信済みか */
    this.nowPlayingSent = false;

    /** @type {(status: string, extra?: object) => void} UI通知コールバック */
    this.onStatusChange = null;

    /** @type {boolean} キューフラッシュ実行中フラグ（多重起動防止） */
    this._flushing = false;

    // オンライン復帰を監視してキューをフラッシュ
    window.addEventListener('online', () => {
      this._notify('online');
      this.flushQueue().catch(err => console.warn('自動フラッシュ失敗:', err));
    });
    window.addEventListener('offline', () => this._notify('offline'));
  }

  /**
   * 状態変化を UI に通知する（任意）。
   * @param {string} status - 'online'|'offline'|'queued'|'scrobbled'|'flushed'|'error'
   * @param {object} [extra]
   */
  _notify(status, extra) {
    if (this.onStatusChange) {
      try { this.onStatusChange(status, extra || {}); } catch (_) { /* ignore */ }
    }
  }

  /**
   * メタ情報が Scrobble 可能かを検証する。
   * Last.fm API の必須条件: artist と track の両方が空でない。
   * @param {object} info
   * @returns {boolean}
   */
  _isScrobblable(info) {
    if (!info) return false;
    const artist = (info.artist || '').trim();
    const track = (info.track || '').trim();
    return artist.length > 0 && track.length > 0;
  }

  /**
   * 再生開始イベント。Now Playing を送信し内部状態を初期化する。
   * @param {object} info - スクロブル情報（artist, track, album, duration, ...）
   */
  async onTrackStart(info) {
    this.currentTrack = info ? { ...info } : null;
    this.playStartTs = Math.floor(Date.now() / 1000);
    this.currentScrobbled = false;
    this.nowPlayingSent = false;

    if (!this.client.isAuthenticated()) return;
    if (!this._isScrobblable(info)) return;

    // オンラインのみ Now Playing 送信（キューには入れない：瞬間的な状態のため）
    if (navigator.onLine) {
      try {
        await this.client.updateNowPlaying(info);
        this.nowPlayingSent = true;
      } catch (err) {
        console.warn('Now Playing 送信失敗:', err);
      }
    }
  }

  /**
   * 再生進行イベント。
   * 閾値到達（曲の50%以上 or 4分以上）で Scrobble 登録を行う。
   * @param {number} currentTime - 再生位置（秒）
   * @param {number} duration - 曲全体の長さ（秒）
   */
  async onProgress(currentTime, duration) {
    if (this.currentScrobbled) return;
    if (!this.client.isAuthenticated()) return;
    if (!this.currentTrack || !this._isScrobblable(this.currentTrack)) return;
    if (!isFinite(duration) || duration < 30) return; // 30秒未満は対象外
    if (!isFinite(currentTime)) return;

    const half = duration * 0.5;
    const fourMin = 240;
    if (currentTime >= half || currentTime >= fourMin) {
      this.currentScrobbled = true;
      await this._registerScrobble();
    }
  }

  /**
   * 再生終了イベント。
   * 閾値に達していたが onProgress で登録されなかった場合の補完。
   * @param {number} playedDuration - 実再生秒数（おおよそ）
   * @param {number} duration - 曲全体の長さ（秒）
   */
  async onTrackEnd(playedDuration, duration) {
    if (this.currentScrobbled) return;
    if (!this.client.isAuthenticated()) return;
    if (!this.currentTrack || !this._isScrobblable(this.currentTrack)) return;
    if (!isFinite(duration) || duration < 30) return;
    const half = duration * 0.5;
    if (playedDuration >= half || playedDuration >= 240) {
      this.currentScrobbled = true;
      await this._registerScrobble();
    }
  }

  /**
   * Scrobble を送信する。
   * オンラインなら API へ、失敗またはオフラインなら IndexedDB キューへ。
   */
  async _registerScrobble() {
    const entry = {
      ...this.currentTrack,
      timestamp: this.playStartTs || Math.floor(Date.now() / 1000),
    };

    if (navigator.onLine) {
      try {
        await this.client.scrobbleOne(entry);
        this._notify('scrobbled', { entry });
        return;
      } catch (err) {
        console.warn('Scrobble 送信失敗、キューへ退避:', err);
        // 上位 UI にもエラー内容を伝える
        this._notify('error', { error: err, entry });
      }
    }

    // オフライン or 送信失敗 → キューへ
    try {
      await this.queue.enqueue(entry);
      this._notify('queued', { entry });
    } catch (err) {
      console.error('キュー登録失敗:', err);
      this._notify('error', { error: err });
    }
  }

  /**
   * キューに溜まっているスクロブルを Last.fm へ送信する。
   * オンラインかつ認証済みの場合のみ実行。最大 50 件ずつバッチ送信。
   * @returns {Promise<{sent: number, remaining: number}>}
   */
  async flushQueue() {
    if (this._flushing) return { sent: 0, remaining: await this.queue.count() };
    if (!navigator.onLine) return { sent: 0, remaining: await this.queue.count() };
    if (!this.client.isAuthenticated()) return { sent: 0, remaining: await this.queue.count() };

    this._flushing = true;
    let totalSent = 0;
    try {
      while (true) {
        const all = await this.queue.getAll();
        if (all.length === 0) break;
        const batch = all.slice(0, 50);
        try {
          await this.client.scrobbleBatch(batch);
          await this.queue.deleteMany(batch.map(e => e.id));
          totalSent += batch.length;
          this._notify('flushed', { sent: batch.length });
        } catch (err) {
          // 認証エラー（9: Invalid session key）は即座に中断
          if (err.code === 9) {
            console.warn('セッションキー無効、ログアウトします');
            this.client.logout();
            this._notify('error', { error: err });
          } else {
            console.warn('バッチ送信失敗、次回に再試行:', err);
            this._notify('error', { error: err });
          }
          break;
        }
      }
    } finally {
      this._flushing = false;
    }
    const remaining = await this.queue.count();
    return { sent: totalSent, remaining };
  }
}

// ブラウザ環境でグローバルに公開
if (typeof window !== 'undefined') {
  window.LastFmClient = LastFmClient;
  window.ScrobbleQueue = ScrobbleQueue;
  window.ScrobbleManager = ScrobbleManager;
}
