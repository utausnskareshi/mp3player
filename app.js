/**
 * PWA MP3 Player - メインアプリケーション
 *
 * 機能:
 * - IndexedDBによるMP3ファイルの永続保存（オフライン再生対応）
 * - Web Audio API + AudioWorklet によるオーディオ再生
 * - WebAssembly によるスペクトラム解析・レベルメーター
 * - Media Session API によるロック画面コントロール
 * - プレイリスト管理（並び替え・削除）
 */

// ============================================================
// ID3v2 タグからアートワーク（APICフレーム）を抽出するユーティリティ
//
// ID3v2 ヘッダ構造 (10バイト):
//   "ID3" (3B) / version(2B) / flags(1B) / size(4B synchsafe)
// APICフレーム (v2.3/v2.4):
//   frameID(4B) / size(4B) / flags(2B) /
//   [text encoding(1B), mime(null終端), picture type(1B), description(null終端), 画像データ]
// PICフレーム (v2.2):
//   frameID(3B) / size(3B) /
//   [encoding(1B), image format 3B, picture type(1B), description(null終端), 画像データ]
//
// 解析に失敗した場合や見つからない場合は null を返す。
// ============================================================
/**
 * MP3ファイルのArrayBufferからアートワーク画像を抽出する。
 * @param {ArrayBuffer} arrayBuffer - MP3バイナリ
 * @returns {{mimeType: string, data: Uint8Array}|null} アートワーク情報 / 見つからない場合null
 */
function extractArtwork(arrayBuffer) {
  try {
    const view = new DataView(arrayBuffer);
    const bytes = new Uint8Array(arrayBuffer);

    // "ID3" マジックナンバーの確認
    if (bytes.length < 10) return null;
    if (bytes[0] !== 0x49 || bytes[1] !== 0x44 || bytes[2] !== 0x33) return null;

    const majorVersion = bytes[3]; // 2, 3, 4 のいずれか
    // size はsynchsafe integer（各バイトの最上位ビットを無視した28bit値）
    const tagSize = ((bytes[6] & 0x7f) << 21) | ((bytes[7] & 0x7f) << 14)
                  | ((bytes[8] & 0x7f) << 7)  | (bytes[9] & 0x7f);
    const tagEnd = Math.min(10 + tagSize, bytes.length);

    let offset = 10;
    while (offset < tagEnd) {
      // v2.2 は3文字ID/3Bサイズ、v2.3/v2.4 は4文字ID/4Bサイズ
      if (majorVersion === 2) {
        if (offset + 6 > tagEnd) break;
        const id = String.fromCharCode(bytes[offset], bytes[offset + 1], bytes[offset + 2]);
        const frameSize = (bytes[offset + 3] << 16) | (bytes[offset + 4] << 8) | bytes[offset + 5];
        if (frameSize <= 0 || offset + 6 + frameSize > tagEnd) break;
        if (id === 'PIC') {
          // PIC: encoding(1B) + format(3B) + picType(1B) + desc(null終端) + data
          const frameStart = offset + 6;
          const encoding = bytes[frameStart];
          const formatCode = String.fromCharCode(
            bytes[frameStart + 1], bytes[frameStart + 2], bytes[frameStart + 3]
          ).toLowerCase();
          const mimeType = formatCode === 'png' ? 'image/png' : 'image/jpeg';
          // description (null終端をスキップ)
          let descEnd = frameStart + 5;
          if (encoding === 1) {
            // UTF-16: 二重null終端
            while (descEnd + 1 < frameStart + frameSize
                   && !(bytes[descEnd] === 0 && bytes[descEnd + 1] === 0)) descEnd += 2;
            descEnd += 2;
          } else {
            while (descEnd < frameStart + frameSize && bytes[descEnd] !== 0) descEnd++;
            descEnd += 1;
          }
          const dataStart = descEnd;
          const dataEnd = frameStart + frameSize;
          if (dataEnd > dataStart && dataEnd <= bytes.length) {
            return { mimeType, data: bytes.slice(dataStart, dataEnd) };
          }
        }
        offset += 6 + frameSize;
      } else {
        if (offset + 10 > tagEnd) break;
        const id = String.fromCharCode(
          bytes[offset], bytes[offset + 1], bytes[offset + 2], bytes[offset + 3]
        );
        // v2.4 はsynchsafe、v2.3 は通常の32bit
        let frameSize;
        if (majorVersion === 4) {
          frameSize = ((bytes[offset + 4] & 0x7f) << 21) | ((bytes[offset + 5] & 0x7f) << 14)
                    | ((bytes[offset + 6] & 0x7f) << 7)  | (bytes[offset + 7] & 0x7f);
        } else {
          frameSize = view.getUint32(offset + 4, false);
        }
        if (frameSize <= 0 || offset + 10 + frameSize > tagEnd) break;
        if (id === 'APIC') {
          const frameStart = offset + 10;
          const frameEnd = frameStart + frameSize;
          const encoding = bytes[frameStart];
          // MIME type (null終端ASCII)
          let p = frameStart + 1;
          let mimeStart = p;
          while (p < frameEnd && bytes[p] !== 0) p++;
          const mimeType = new TextDecoder('ascii').decode(bytes.slice(mimeStart, p)) || 'image/jpeg';
          p += 1; // null終端をスキップ
          if (p >= frameEnd) { offset += 10 + frameSize; continue; }
          // picture type (1B)
          p += 1;
          // description (encoding依存の終端)
          if (encoding === 1 || encoding === 2) {
            // UTF-16系: 二重null終端
            while (p + 1 < frameEnd && !(bytes[p] === 0 && bytes[p + 1] === 0)) p += 2;
            p += 2;
          } else {
            while (p < frameEnd && bytes[p] !== 0) p++;
            p += 1;
          }
          if (p < frameEnd) {
            const data = bytes.slice(p, frameEnd);
            // MIMEが "-->" の場合はURL参照（未対応）
            if (mimeType.trim() !== '-->') {
              return { mimeType: mimeType.startsWith('image/') ? mimeType : `image/${mimeType}`, data };
            }
          }
        }
        offset += 10 + frameSize;
      }
    }
    return null;
  } catch (err) {
    console.warn('アートワーク抽出失敗:', err);
    return null;
  }
}

// ============================================================
// ID3v2 テキストフレームの文字列デコード
//
// encoding バイトに応じて各種エンコーディングを切り替える:
//   0: ISO-8859-1 （null終端1バイト）
//   1: UTF-16 (BOM 付き、二重null終端)
//   2: UTF-16BE (BOM なし、二重null終端)
//   3: UTF-8 （null終端1バイト）
// ============================================================
/**
 * ID3 テキストフレームをデコードして文字列化する。
 * @param {Uint8Array} bytes - 全体のバイト列
 * @param {number} startOffset - フレームデータ開始位置（encoding バイト含む）
 * @param {number} endOffset - フレームデータ終了位置（排他的）
 * @returns {string|null}
 */
function decodeID3TextFrame(bytes, startOffset, endOffset) {
  if (startOffset >= endOffset) return null;
  const encoding = bytes[startOffset];
  const payload = bytes.slice(startOffset + 1, endOffset);
  if (payload.length === 0) return null;
  try {
    // ------------------------------------------------------------
    // 末尾 null 終端の除去はエンコーディングごとに単位が異なる。
    //   encoding 0 (ISO-8859-1) / 3 (UTF-8): 1 バイトの 0x00
    //   encoding 1 (UTF-16 + BOM) / 2 (UTF-16BE): 2 バイトの 0x00 0x00
    //
    // 【過去のバグ】
    // UTF-16 で末尾 null を 1 バイト単位で削ると、ASCII 文字の高位バイト
    // （例: 'n'=0x6E,0x00 の 0x00）まで削られてバイト長が奇数になり、
    // 最後の文字が化ける現象が発生していた。
    // ------------------------------------------------------------
    if (encoding === 0) {
      // ISO-8859-1: 末尾の単独 0x00 を除去
      let end = payload.length;
      while (end > 0 && payload[end - 1] === 0) end--;
      return new TextDecoder('iso-8859-1').decode(payload.slice(0, end));
    }
    if (encoding === 3) {
      // UTF-8: 末尾の単独 0x00 を除去
      let end = payload.length;
      while (end > 0 && payload[end - 1] === 0) end--;
      return new TextDecoder('utf-8').decode(payload.slice(0, end));
    }
    if (encoding === 1) {
      // UTF-16 (BOM 付き): BOM を解釈してデコーダを切り替える
      let decoder;
      let data;
      if (payload.length >= 2 && payload[0] === 0xFF && payload[1] === 0xFE) {
        decoder = new TextDecoder('utf-16le');
        data = payload.slice(2);
      } else if (payload.length >= 2 && payload[0] === 0xFE && payload[1] === 0xFF) {
        decoder = new TextDecoder('utf-16be');
        data = payload.slice(2);
      } else {
        // BOM なしの不正データは LE と仮定（Windows 由来の多くのタガーが該当）
        decoder = new TextDecoder('utf-16le');
        data = payload;
      }
      // 2 バイト単位 (0x00 0x00) で末尾 null コードユニットを除去
      let end = data.length;
      if (end % 2 !== 0) end--; // 奇数長は破損とみなし末尾を切り捨て
      while (end >= 2 && data[end - 1] === 0 && data[end - 2] === 0) end -= 2;
      return decoder.decode(data.slice(0, end));
    }
    if (encoding === 2) {
      // UTF-16BE (BOM なし): 2 バイト単位で末尾 null を除去
      let end = payload.length;
      if (end % 2 !== 0) end--;
      while (end >= 2 && payload[end - 1] === 0 && payload[end - 2] === 0) end -= 2;
      return new TextDecoder('utf-16be').decode(payload.slice(0, end));
    }
    // 未知の encoding コードは UTF-8 として扱う（安全側のフォールバック）
    let end = payload.length;
    while (end > 0 && payload[end - 1] === 0) end--;
    return new TextDecoder('utf-8').decode(payload.slice(0, end));
  } catch (_) {
    return null;
  }
}

/**
 * UFID/UFI フレームから MusicBrainz Track ID (MBID) を抽出する。
 * フレーム構造: owner (null 終端 ASCII) + identifier (バイナリ)
 * MusicBrainz の場合 owner は "http://musicbrainz.org"。
 * @param {Uint8Array} bytes
 * @param {number} startOffset
 * @param {number} endOffset
 * @returns {string|null}
 */
function decodeID3UFIDFrame(bytes, startOffset, endOffset) {
  let p = startOffset;
  while (p < endOffset && bytes[p] !== 0) p++;
  if (p <= startOffset) return null;
  const owner = new TextDecoder('ascii').decode(bytes.slice(startOffset, p)).toLowerCase();
  if (!owner.includes('musicbrainz')) return null;
  p++;
  if (p >= endOffset) return null;
  try {
    return new TextDecoder('ascii').decode(bytes.slice(p, endOffset)).replace(/\0/g, '').trim() || null;
  } catch (_) {
    return null;
  }
}

// ============================================================
// ID3v2 タグからメタデータ一式を抽出する
//
// 取得対象フレーム (v2.2 / v2.3 / v2.4):
//   TT2 / TIT2 - タイトル
//   TP1 / TPE1 - アーティスト
//   TP2 / TPE2 - アルバムアーティスト
//   TAL / TALB - アルバム
//   TRK / TRCK - トラック番号 ("3/10" 形式の場合は分子を抜き出す)
//   TYE / TYER / TDRC - 年
//   TCO / TCON - ジャンル
//   UFI / UFID - MusicBrainz ID (owner が musicbrainz.org の場合)
//   PIC / APIC - アートワーク（extractArtwork を再利用）
// ============================================================
/**
 * @param {ArrayBuffer} arrayBuffer - MP3 バイナリ
 * @returns {{artwork: ({mimeType:string,data:Uint8Array}|null),
 *            title: (string|null), artist: (string|null), album: (string|null),
 *            albumArtist: (string|null), trackNumber: (string|null),
 *            year: (string|null), genre: (string|null), mbid: (string|null)}}
 */
function parseID3Tags(arrayBuffer) {
  const result = {
    artwork: null,
    title: null,
    artist: null,
    album: null,
    albumArtist: null,
    trackNumber: null,
    year: null,
    genre: null,
    mbid: null,
  };
  try {
    const view = new DataView(arrayBuffer);
    const bytes = new Uint8Array(arrayBuffer);
    if (bytes.length < 10) return result;
    if (bytes[0] !== 0x49 || bytes[1] !== 0x44 || bytes[2] !== 0x33) return result;
    const majorVersion = bytes[3];
    const tagSize = ((bytes[6] & 0x7f) << 21) | ((bytes[7] & 0x7f) << 14)
                  | ((bytes[8] & 0x7f) << 7)  | (bytes[9] & 0x7f);
    const tagEnd = Math.min(10 + tagSize, bytes.length);

    // フレーム ID ↔ 結果フィールドのマッピング
    const textMap22 = {
      TT2: 'title', TP1: 'artist', TP2: 'albumArtist', TAL: 'album',
      TRK: 'trackNumber', TYE: 'year', TCO: 'genre',
    };
    const textMap23 = {
      TIT2: 'title', TPE1: 'artist', TPE2: 'albumArtist', TALB: 'album',
      TRCK: 'trackNumber', TYER: 'year', TDRC: 'year', TCON: 'genre',
    };

    let offset = 10;
    while (offset < tagEnd) {
      if (majorVersion === 2) {
        if (offset + 6 > tagEnd) break;
        const id = String.fromCharCode(bytes[offset], bytes[offset + 1], bytes[offset + 2]);
        const frameSize = (bytes[offset + 3] << 16) | (bytes[offset + 4] << 8) | bytes[offset + 5];
        if (frameSize <= 0 || offset + 6 + frameSize > tagEnd) break;
        const frameStart = offset + 6;
        const frameEnd = frameStart + frameSize;
        const field = textMap22[id];
        if (field && !result[field]) {
          result[field] = decodeID3TextFrame(bytes, frameStart, frameEnd);
        } else if (id === 'UFI' && !result.mbid) {
          result.mbid = decodeID3UFIDFrame(bytes, frameStart, frameEnd);
        }
        offset += 6 + frameSize;
      } else {
        if (offset + 10 > tagEnd) break;
        const id = String.fromCharCode(
          bytes[offset], bytes[offset + 1], bytes[offset + 2], bytes[offset + 3]
        );
        let frameSize;
        if (majorVersion === 4) {
          frameSize = ((bytes[offset + 4] & 0x7f) << 21) | ((bytes[offset + 5] & 0x7f) << 14)
                    | ((bytes[offset + 6] & 0x7f) << 7)  | (bytes[offset + 7] & 0x7f);
        } else {
          frameSize = view.getUint32(offset + 4, false);
        }
        if (frameSize <= 0 || offset + 10 + frameSize > tagEnd) break;
        const frameStart = offset + 10;
        const frameEnd = frameStart + frameSize;
        const field = textMap23[id];
        if (field && !result[field]) {
          result[field] = decodeID3TextFrame(bytes, frameStart, frameEnd);
        } else if (id === 'UFID' && !result.mbid) {
          result.mbid = decodeID3UFIDFrame(bytes, frameStart, frameEnd);
        }
        offset += 10 + frameSize;
      }
    }

    // アートワークは従来関数を再利用
    result.artwork = extractArtwork(arrayBuffer);

    // 文字列の正規化（null 除去 + トリム）
    for (const k of ['title', 'artist', 'album', 'albumArtist',
                     'trackNumber', 'year', 'genre', 'mbid']) {
      if (typeof result[k] === 'string') {
        const v = result[k].replace(/\0/g, '').trim();
        result[k] = v.length > 0 ? v : null;
      }
    }

    // "3/10" 形式のトラック番号は分子のみを残す
    if (result.trackNumber && /^\d+\s*\//.test(result.trackNumber)) {
      result.trackNumber = result.trackNumber.split('/')[0].trim();
    }

    return result;
  } catch (err) {
    console.warn('ID3タグ解析失敗:', err);
    return result;
  }
}

// ============================================================
// IndexedDB ストレージ管理
// ============================================================
class MusicStore {
  /** @type {string} データベース名 */
  static DB_NAME = 'pwa-mp3-player';
  /**
   * データベースバージョン。
   * スキーマ変更時にインクリメントし onupgradeneeded でマイグレーションを走らせる。
   */
  static DB_VERSION = 1;
  /** @type {number} タグパーサーのバージョン（再解析判定に使用） */
  static TAGS_PARSER_VERSION = 1;
  /** @type {string} オブジェクトストア名 */
  static STORE_NAME = 'tracks';

  constructor() {
    /** @type {IDBDatabase|null} */
    this.db = null;
  }

  /**
   * IndexedDBを初期化
   * @returns {Promise<void>}
   */
  async init() {
    return new Promise((resolve, reject) => {
      const request = indexedDB.open(MusicStore.DB_NAME, MusicStore.DB_VERSION);
      request.onupgradeneeded = (event) => {
        const db = event.target.result;
        // tracks ストアを新規作成
        // name / addedAt / order のインデックスを用意しておく
        if (!db.objectStoreNames.contains(MusicStore.STORE_NAME)) {
          const store = db.createObjectStore(MusicStore.STORE_NAME, { keyPath: 'id' });
          store.createIndex('name', 'name', { unique: false });
          store.createIndex('addedAt', 'addedAt', { unique: false });
          store.createIndex('order', 'order', { unique: false });
        }
      };
      request.onsuccess = (event) => {
        this.db = event.target.result;
        resolve();
      };
      request.onerror = (event) => {
        reject(new Error(`IndexedDB初期化エラー: ${event.target.error}`));
      };
    });
  }

  /**
   * 現在保存されているトラックの最大 order を返す。
   * 新規追加時に末尾（maxOrder + 1）へ挿入するために使う。
   *
   * 【最適化】
   * getAllTracks() を呼ぶと全 MP3 本体（ArrayBuffer）を読み込むため、
   * N 件の一括インポート時は N² の I/O になりうる。
   * `order` インデックスの降順カーソルで先頭 1 件だけ読めば、
   * MP3 本体を読まずに最大値を得られる。
   * @returns {Promise<number>}
   */
  async _getMaxOrder() {
    return new Promise((resolve, reject) => {
      const tx = this.db.transaction(MusicStore.STORE_NAME, 'readonly');
      const store = tx.objectStore(MusicStore.STORE_NAME);
      const req = store.index('order').openCursor(null, 'prev');
      req.onsuccess = (e) => {
        const cursor = e.target.result;
        resolve(cursor ? (cursor.value.order || 0) : 0);
      };
      req.onerror = (e) => reject(new Error(`order取得エラー: ${e.target.error}`));
    });
  }

  /**
   * MP3ファイルを保存
   * @param {File} file - MP3ファイル
   * @returns {Promise<object>} 保存されたトラック情報
   */
  async addTrack(file) {
    // 現在の最大orderを取得して末尾に追加（index 1件読みで軽量）
    const maxOrder = await this._getMaxOrder();

    const arrayBuffer = await file.arrayBuffer();
    // ID3v2 タグを一括解析（アートワーク + テキストタグ）
    const tagData = parseID3Tags(arrayBuffer);
    const track = {
      id: `track_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`,
      name: file.name.replace(/\.mp3$/i, ''),
      fileName: file.name,
      size: file.size,
      type: file.type || 'audio/mpeg',
      data: arrayBuffer,
      artwork: tagData.artwork, // {mimeType: string, data: Uint8Array} または null
      // Last.fm Scrobble 用メタデータ（ID3v2 由来）
      tags: {
        title: tagData.title,
        artist: tagData.artist,
        album: tagData.album,
        albumArtist: tagData.albumArtist,
        trackNumber: tagData.trackNumber,
        year: tagData.year,
        genre: tagData.genre,
        mbid: tagData.mbid,
      },
      // タグ解析器のバージョン（将来バグ修正時の再解析判定用）
      tagsParserVersion: MusicStore.TAGS_PARSER_VERSION,
      addedAt: Date.now(),
      order: maxOrder + 1,
      disabled: false,
    };
    return new Promise((resolve, reject) => {
      const tx = this.db.transaction(MusicStore.STORE_NAME, 'readwrite');
      const store = tx.objectStore(MusicStore.STORE_NAME);
      const request = store.put(track);
      request.onsuccess = () => resolve(track);
      request.onerror = (event) => reject(new Error(`保存エラー: ${event.target.error}`));
    });
  }

  /**
   * 全トラックのメタデータを取得（データ本体は除外）
   * @returns {Promise<object[]>}
   */
  async getAllTracks() {
    return new Promise((resolve, reject) => {
      const tx = this.db.transaction(MusicStore.STORE_NAME, 'readonly');
      const store = tx.objectStore(MusicStore.STORE_NAME);
      const request = store.getAll();
      request.onsuccess = (event) => {
        const tracks = event.target.result.map(t => ({
          id: t.id,
          name: t.name,
          fileName: t.fileName,
          size: t.size,
          addedAt: t.addedAt,
          order: t.order !== undefined ? t.order : t.addedAt,
          disabled: !!t.disabled,
          artwork: t.artwork || null,
          // Last.fm Scrobble 用メタデータ（未解析の旧レコードは null 埋め）
          tags: t.tags || {
            title: null, artist: null, album: null, albumArtist: null,
            trackNumber: null, year: null, genre: null, mbid: null,
          },
        }));
        // orderでソート
        tracks.sort((a, b) => a.order - b.order);
        resolve(tracks);
      };
      request.onerror = (event) => reject(new Error(`取得エラー: ${event.target.error}`));
    });
  }

  /**
   * トラックのオーディオデータを取得
   * @param {string} id - トラックID
   * @returns {Promise<ArrayBuffer>}
   */
  async getTrackData(id) {
    return new Promise((resolve, reject) => {
      const tx = this.db.transaction(MusicStore.STORE_NAME, 'readonly');
      const store = tx.objectStore(MusicStore.STORE_NAME);
      const request = store.get(id);
      request.onsuccess = (event) => {
        if (event.target.result) {
          resolve(event.target.result.data);
        } else {
          reject(new Error('トラックが見つかりません'));
        }
      };
      request.onerror = (event) => reject(new Error(`取得エラー: ${event.target.error}`));
    });
  }

  /**
   * トラックを削除
   * @param {string} id - トラックID
   * @returns {Promise<void>}
   */
  async deleteTrack(id) {
    return new Promise((resolve, reject) => {
      const tx = this.db.transaction(MusicStore.STORE_NAME, 'readwrite');
      const store = tx.objectStore(MusicStore.STORE_NAME);
      const request = store.delete(id);
      request.onsuccess = () => resolve();
      request.onerror = (event) => reject(new Error(`削除エラー: ${event.target.error}`));
    });
  }

  /**
   * トラックのメタデータを部分更新（order, disabled等）
   * データ本体(data)は変更せずにメタ情報だけ更新する
   * @param {string} id - トラックID
   * @param {object} fields - 更新するフィールド
   * @returns {Promise<void>}
   */
  async updateTrack(id, fields) {
    return new Promise((resolve, reject) => {
      const tx = this.db.transaction(MusicStore.STORE_NAME, 'readwrite');
      const store = tx.objectStore(MusicStore.STORE_NAME);
      const getReq = store.get(id);
      getReq.onsuccess = (event) => {
        const record = event.target.result;
        if (!record) { reject(new Error('トラックが見つかりません')); return; }
        Object.assign(record, fields);
        const putReq = store.put(record);
        putReq.onsuccess = () => resolve();
        putReq.onerror = (e) => reject(new Error(`更新エラー: ${e.target.error}`));
      };
      getReq.onerror = (event) => reject(new Error(`取得エラー: ${event.target.error}`));
    });
  }

  /**
   * 複数トラックのorderを一括更新
   * @param {Array<{id: string, order: number}>} orderList
   * @returns {Promise<void>}
   */
  async reorderTracks(orderList) {
    const tx = this.db.transaction(MusicStore.STORE_NAME, 'readwrite');
    const store = tx.objectStore(MusicStore.STORE_NAME);
    for (const { id, order } of orderList) {
      const getReq = store.get(id);
      await new Promise((resolve, reject) => {
        getReq.onsuccess = (event) => {
          const record = event.target.result;
          if (record) {
            record.order = order;
            store.put(record);
          }
          resolve();
        };
        getReq.onerror = () => resolve();
      });
    }
    return new Promise((resolve) => {
      tx.oncomplete = () => resolve();
      tx.onerror = () => resolve();
    });
  }
}

// ============================================================
// オーディオエンジン
// <audio>要素ベースの実装（iOSバックグラウンド再生対応）
//
// 【設計】
// - 音声出力: <audio>要素が直接担当（AudioContext不使用 → ロック画面でも継続）
// - 解析用:   同じMP3を decodeAudioData() で別途デコードしPCMデータを保持。
//             再生位置に合わせてPCMサンプルを切り出し、Wasmで解析。
//             AudioContextを音声経路に介在させないためバックグラウンド再生に影響なし。
// ============================================================
class AudioEngine {
  constructor() {
    /** @type {HTMLAudioElement} 再生の主体となるaudio要素 */
    this.audioEl = document.createElement('audio');
    /** @type {AudioContext|null} デコード専用（音声出力には使わない） */
    this._decodeCtx = null;
    /** @type {AudioBuffer|null} デコード済みPCMデータ（解析用） */
    this.pcmBuffer = null;
    /** @type {WasmAudioProcessor|null} Wasmプロセッサ */
    this.wasmProcessor = null;
    /** @type {'stopped'|'playing'|'paused'} 再生状態 */
    this.state = 'stopped';
    /** @type {number} ボリューム（0.0〜1.0） */
    this.volume = 1.0;
    /** @type {string|null} 現在のBlobURL（メモリリーク防止用） */
    this._currentBlobUrl = null;
    /** @type {Function|null} 再生完了コールバック */
    this.onEnded = null;
    /** @type {Function|null} 再生位置更新コールバック（timeupdate由来）
     *  iOS ロック画面ではrAFが停止するためScrobble閾値判定に使用する。 */
    this.onTimeUpdate = null;

    // audio要素の基本設定
    this.audioEl.setAttribute('playsinline', '');
    this.audioEl.setAttribute('webkit-playsinline', '');
    this.audioEl.preload = 'auto';

    // 再生完了イベント
    this.audioEl.addEventListener('ended', () => {
      this.state = 'stopped';
      if (this.onEnded) this.onEnded();
    });

    // timeupdate イベント（バックグラウンド再生中も発火する）
    // 頻度はブラウザ実装依存で概ね 250ms〜1s 間隔。
    this.audioEl.addEventListener('timeupdate', () => {
      if (this.onTimeUpdate) {
        try {
          this.onTimeUpdate(this.audioEl.currentTime, this.audioEl.duration);
        } catch (_) { /* コールバックの失敗で再生を止めない */ }
      }
    });

    // エラーハンドリング
    this.audioEl.addEventListener('error', (e) => {
      console.error('Audio要素エラー:', e);
      this.state = 'stopped';
    });
  }

  /**
   * オーディオエンジンを初期化
   * デコード用AudioContextとWasmプロセッサを準備
   */
  async init() {
    // デコード専用AudioContext（音声出力には一切使わない）
    this._decodeCtx = new (window.AudioContext || window.webkitAudioContext)();

    // Wasmプロセッサ初期化
    try {
      this.wasmProcessor = new WasmAudioProcessor();
      await this.wasmProcessor.init();
      console.log('WebAssemblyオーディオプロセッサ初期化完了');
    } catch (err) {
      console.warn('Wasmプロセッサ初期化失敗、JSフォールバック使用:', err);
      this.wasmProcessor = null;
    }
  }

  /**
   * AudioContextを再開（iOSではユーザー操作後に必要）
   */
  async resume() {
    if (this._decodeCtx && this._decodeCtx.state === 'suspended') {
      await this._decodeCtx.resume();
    }
  }

  /**
   * MP3データをロード
   * - BlobURLを生成し<audio>要素にセット（再生用）
   * - decodeAudioDataでPCMデコード（解析用）
   * @param {ArrayBuffer} arrayBuffer - MP3バイナリデータ
   */
  async loadAudio(arrayBuffer) {
    await this.resume();
    this.stop();

    // 前のBlobURLを解放
    if (this._currentBlobUrl) {
      URL.revokeObjectURL(this._currentBlobUrl);
      this._currentBlobUrl = null;
    }

    // --- 再生用: <audio>要素にBlobURLをセット ---
    const blob = new Blob([arrayBuffer], { type: 'audio/mpeg' });
    this._currentBlobUrl = URL.createObjectURL(blob);
    this.audioEl.src = this._currentBlobUrl;
    this.audioEl.load();

    // --- 解析用: PCMデコード（AudioContextを音声出力には使わない） ---
    try {
      this.pcmBuffer = await this._decodeCtx.decodeAudioData(arrayBuffer.slice(0));
      console.log(`PCMデコード完了: ${this.pcmBuffer.duration.toFixed(1)}秒, ${this.pcmBuffer.numberOfChannels}ch`);
    } catch (err) {
      console.warn('PCMデコード失敗（解析なしで再生は継続）:', err);
      this.pcmBuffer = null;
    }

    // メタデータの読み込みを待つ
    await new Promise((resolve, reject) => {
      const onLoaded = () => {
        this.audioEl.removeEventListener('loadedmetadata', onLoaded);
        this.audioEl.removeEventListener('error', onError);
        resolve();
      };
      const onError = () => {
        this.audioEl.removeEventListener('loadedmetadata', onLoaded);
        this.audioEl.removeEventListener('error', onError);
        reject(new Error('オーディオの読み込みに失敗しました'));
      };
      // 既にメタデータが読み込まれている場合
      if (this.audioEl.readyState >= 1) {
        resolve();
        return;
      }
      this.audioEl.addEventListener('loadedmetadata', onLoaded);
      this.audioEl.addEventListener('error', onError);
    });
  }

  /**
   * 再生開始
   * @param {number} offset - 開始位置（秒）
   */
  async play(offset = 0) {
    if (!this.audioEl.src) return;
    await this.resume();

    if (offset !== undefined && isFinite(offset)) {
      this.audioEl.currentTime = offset;
    }

    try {
      await this.audioEl.play();
      this.state = 'playing';
    } catch (err) {
      console.error('再生開始エラー:', err);
    }
  }

  /** 一時停止 */
  pause() {
    if (this.state !== 'playing') return;
    this.audioEl.pause();
    this.state = 'paused';
  }

  /** 停止 */
  stop() {
    this.audioEl.pause();
    if (this.audioEl.src) {
      this.audioEl.currentTime = 0;
    }
    this.state = 'stopped';
  }

  /** 再生/一時停止トグル */
  async togglePlayPause() {
    if (this.state === 'playing') {
      this.pause();
    } else if (this.state === 'paused') {
      await this.play(this.audioEl.currentTime);
    } else if (this.audioEl.src) {
      await this.play(0);
    }
  }

  /** シーク @param {number} time 秒 */
  seek(time) {
    this.audioEl.currentTime = Math.max(0, Math.min(time, this.duration));
  }

  /** ボリューム設定 @param {number} value 0.0〜1.0 */
  setVolume(value) {
    this.volume = Math.max(0, Math.min(1, value));
    this.audioEl.volume = this.volume;
  }

  /** 現在の再生位置（秒） */
  get currentTime() {
    return this.audioEl.currentTime || 0;
  }

  /** 総再生時間（秒） */
  get duration() {
    const d = this.audioEl.duration;
    return isFinite(d) ? d : 0;
  }

  // ============================================================
  // PCMバッファから現在の再生位置のサンプルを切り出す（解析の基盤）
  // ============================================================

  /**
   * 現在の再生位置周辺のPCMサンプルを取得する。
   *
   * 【バッファ再利用】
   * 毎フレーム複数の解析関数（Spectrum/RMS/Peak）から呼ばれるため、
   * 毎回 `new Float32Array(2048)` を割り当てるとヒープ圧を生む。
   * サンプル数が変わらない限り内部バッファ `_sampleBuffer` を再利用する。
   *
   * 【注意】
   * 戻り値は内部バッファへの参照。次回 `_getCurrentSamples` 呼び出しで
   * 上書きされる。同フレーム内で使い終わる前提でのみ使用可。
   *
   * @param {number} sampleCount - 取得サンプル数
   * @returns {Float32Array} モノラルに変換されたサンプル（内部バッファ）
   */
  _getCurrentSamples(sampleCount = 2048) {
    // バッファサイズが変わったら作り直す（通常は 2048 固定）
    if (!this._sampleBuffer || this._sampleBuffer.length !== sampleCount) {
      this._sampleBuffer = new Float32Array(sampleCount);
    }
    const result = this._sampleBuffer;

    if (!this.pcmBuffer || this.state !== 'playing') {
      result.fill(0);
      return result;
    }

    const sampleRate = this.pcmBuffer.sampleRate;
    const currentSample = Math.floor(this.currentTime * sampleRate);
    const totalSamples = this.pcmBuffer.length;
    const channels = this.pcmBuffer.numberOfChannels;

    // 開始位置（はみ出し防止）
    const start = Math.max(0, Math.min(currentSample, totalSamples - sampleCount));
    const end = Math.min(start + sampleCount, totalSamples);
    const actualLen = end - start;

    // 末尾をゼロで埋めておく（前回の値が残らないよう）
    if (actualLen < sampleCount) result.fill(0, actualLen);

    // モノラルに変換（ステレオの場合は平均）
    const ch0 = this.pcmBuffer.getChannelData(0);
    if (channels >= 2) {
      const ch1 = this.pcmBuffer.getChannelData(1);
      for (let i = 0; i < actualLen; i++) {
        result[i] = (ch0[start + i] + ch1[start + i]) * 0.5;
      }
    } else {
      for (let i = 0; i < actualLen; i++) {
        result[i] = ch0[start + i];
      }
    }

    return result;
  }

  // ============================================================
  // 解析メソッド（PCMバッファ + Wasm で処理）
  // ============================================================

  /**
   * 指定サンプル列からスペクトラムを計算する（Wasm 優先・JS フォールバック）。
   * 同フレーム内で Spectrum/RMS/Peak を計算する際、サンプル取得を1度で済ませて
   * この関数に渡すことで重複サンプリングを避ける。
   * @param {Float32Array} samples
   * @param {number} bins
   * @returns {Float32Array}
   */
  computeSpectrumFrom(samples, bins = 64) {
    if (!samples || samples.length === 0) return new Float32Array(bins);
    if (this.wasmProcessor && this.wasmProcessor.ready) {
      return this.wasmProcessor.computeSpectrum(samples, bins);
    }
    // JSフォールバック: 簡易DFT
    const N = bins * 2;
    const buf = new Float32Array(N);
    const step = samples.length / N;
    for (let i = 0; i < N; i++) {
      buf[i] = samples[Math.floor(i * step)] || 0;
    }
    const magnitudes = new Float32Array(bins);
    let maxMag = 0;
    for (let k = 0; k < bins; k++) {
      let re = 0, im = 0;
      for (let n = 0; n < N; n++) {
        const angle = (2 * Math.PI * k * n) / N;
        re += buf[n] * Math.cos(angle);
        im -= buf[n] * Math.sin(angle);
      }
      const mag = Math.sqrt(re * re + im * im) / N;
      magnitudes[k] = mag;
      if (mag > maxMag) maxMag = mag;
    }
    if (maxMag > 0) {
      for (let k = 0; k < bins; k++) magnitudes[k] /= maxMag;
    }
    return magnitudes;
  }

  /**
   * 指定サンプル列から RMS を計算する。
   * @param {Float32Array} samples
   * @returns {number}
   */
  computeRMSFrom(samples) {
    if (!samples || samples.length === 0) return 0;
    if (this.wasmProcessor && this.wasmProcessor.ready) {
      return this.wasmProcessor.computeRMS(samples);
    }
    let sum = 0;
    for (let i = 0; i < samples.length; i++) sum += samples[i] * samples[i];
    return Math.sqrt(sum / samples.length);
  }

  /**
   * 指定サンプル列からピークレベルを計算する。
   * @param {Float32Array} samples
   * @returns {number}
   */
  computePeakFrom(samples) {
    if (!samples || samples.length === 0) return 0;
    if (this.wasmProcessor && this.wasmProcessor.ready) {
      return this.wasmProcessor.computePeak(samples);
    }
    let peak = 0;
    for (let i = 0; i < samples.length; i++) {
      const abs = Math.abs(samples[i]);
      if (abs > peak) peak = abs;
    }
    return peak;
  }

  /**
   * スペクトラムデータを取得（単独呼び出し版。内部で _getCurrentSamples を呼ぶ）。
   * 同フレームで複数の解析を行う場合は computeSpectrumFrom() を使ったほうが効率的。
   * @param {number} bins - ビン数
   * @returns {Float32Array}
   */
  getSpectrumData(bins = 64) {
    if (this.state !== 'playing' || !this.pcmBuffer) {
      return new Float32Array(bins);
    }
    return this.computeSpectrumFrom(this._getCurrentSamples(2048), bins);
  }

  /**
   * RMS レベルを取得（単独呼び出し版）。
   * @returns {number}
   */
  getRMSLevel() {
    if (this.state !== 'playing' || !this.pcmBuffer) return 0;
    return this.computeRMSFrom(this._getCurrentSamples(2048));
  }

  /**
   * ピークレベルを取得（単独呼び出し版）。
   * @returns {number}
   */
  getPeakLevel() {
    if (this.state !== 'playing' || !this.pcmBuffer) return 0;
    return this.computePeakFrom(this._getCurrentSamples(2048));
  }
}

// ============================================================
// UIコントローラー
// ============================================================
class PlayerUI {
  constructor() {
    /** @type {MusicStore} */
    this.store = new MusicStore();
    /** @type {AudioEngine} */
    this.engine = new AudioEngine();
    /** @type {object[]} プレイリスト */
    this.playlist = [];
    /** @type {number} 現在のトラックインデックス */
    this.currentIndex = -1;
    /** @type {string|null} 現在のトラックID */
    this.currentTrackId = null;
    /** @type {boolean} リピートモード */
    this.repeat = false;
    /** @type {boolean} シャッフルモード */
    this.shuffle = false;
    /** @type {number|null} アニメーションフレームID */
    this.animationFrameId = null;
    /** @type {boolean} シークバードラッグ中 */
    this.isSeeking = false;
    /** @type {CanvasRenderingContext2D|null} ビジュアライザーコンテキスト */
    this.vizCtx = null;
    /** @type {boolean} 初期化済みフラグ */
    this.initialized = false;
    /** @type {Map<string, string>} トラックID -> アートワークBlobURL（メモリリーク防止用） */
    this._artworkUrls = new Map();
    /** @type {number} ビジュアライザ/レベルメーター描画のフレームカウンタ（30fでScrobbleProgress等に使用） */
    this._frameCount = 0;

    // ------------------------------------------------------------
    // Last.fm Scrobble 統合
    // 認証情報は LastFmClient が localStorage で永続化する。
    // 未認証の場合、ScrobbleManager は何もしない（通常プレーヤーとして動作）。
    // ------------------------------------------------------------
    /** @type {LastFmClient|null} */
    this.lastfmClient = (typeof LastFmClient !== 'undefined') ? new LastFmClient() : null;
    /** @type {ScrobbleManager|null} */
    this.scrobbleManager = null;
  }

  /**
   * トラックのアートワークBlobURLを取得（キャッシュ）
   * @param {object} track
   * @returns {string|null} BlobURL / アートワークなしならnull
   */
  _getArtworkUrl(track) {
    if (!track.artwork || !track.artwork.data) return null;
    if (this._artworkUrls.has(track.id)) return this._artworkUrls.get(track.id);
    try {
      const blob = new Blob([track.artwork.data], { type: track.artwork.mimeType || 'image/jpeg' });
      const url = URL.createObjectURL(blob);
      this._artworkUrls.set(track.id, url);
      return url;
    } catch (err) {
      console.warn('アートワークBlob生成失敗:', err);
      return null;
    }
  }

  /**
   * 不要になったアートワークBlobURLを解放
   * プレイリストに存在しないトラックIDのURLを破棄する
   */
  _cleanupArtworkUrls() {
    const aliveIds = new Set(this.playlist.map(t => t.id));
    for (const [id, url] of this._artworkUrls.entries()) {
      if (!aliveIds.has(id)) {
        URL.revokeObjectURL(url);
        this._artworkUrls.delete(id);
      }
    }
  }

  /**
   * アプリケーション初期化
   */
  async init() {
    try {
      // IndexedDB初期化
      await this.store.init();

      // UI要素のキャッシュ
      this._cacheElements();

      // イベントリスナー登録
      this._bindEvents();

      // Media Session のアクションハンドラは毎曲切替で再登録する必要はないため、
      // 起動時に一度だけバインドする。metadata/position は曲ごとに更新する。
      this._bindMediaSessionHandlers();

      // プレイリスト読み込み
      await this._refreshPlaylist();

      // ビジュアライザー初期化
      this._initVisualizer();

      // インストールバナーの制御
      this._setupInstallPrompt();

      // Last.fm 連携の初期化（ScrobbleManager / UI バインド）
      await this._initLastFm();

      this.initialized = true;
      console.log('PWA MP3 Player 初期化完了');
    } catch (err) {
      console.error('初期化エラー:', err);
      this._showToast('初期化に失敗しました: ' + err.message, 'error');
    }
  }

  /**
   * DOM要素をキャッシュ
   */
  _cacheElements() {
    this.el = {
      // ファイル入力
      fileInput: document.getElementById('fileInput'),
      addButton: document.getElementById('addButton'),
      // プレイリスト
      playlistEl: document.getElementById('playlist'),
      trackCount: document.getElementById('trackCount'),
      // プレイヤーコントロール
      playPauseBtn: document.getElementById('playPauseBtn'),
      prevBtn: document.getElementById('prevBtn'),
      nextBtn: document.getElementById('nextBtn'),
      stopBtn: document.getElementById('stopBtn'),
      repeatBtn: document.getElementById('repeatBtn'),
      shuffleBtn: document.getElementById('shuffleBtn'),
      // 再生情報
      trackTitle: document.getElementById('trackTitle'),
      currentTimeEl: document.getElementById('currentTime'),
      durationEl: document.getElementById('duration'),
      seekBar: document.getElementById('seekBar'),
      seekProgress: document.getElementById('seekProgress'),
      seekHandle: document.getElementById('seekHandle'),
      // ボリューム
      volumeSlider: document.getElementById('volumeSlider'),
      volumeIcon: document.getElementById('volumeIcon'),
      // ビジュアライザー
      visualizer: document.getElementById('visualizer'),
      // レベルメーター
      rmsLevel: document.getElementById('rmsLevel'),
      peakLevel: document.getElementById('peakLevel'),
      // ステータス
      wasmStatus: document.getElementById('wasmStatus'),
      toast: document.getElementById('toast'),
      // Last.fm 連携 UI
      lastfmBtn: document.getElementById('lastfmBtn'),
      lastfmStatus: document.getElementById('lastfmStatus'),
      lastfmModal: document.getElementById('lastfmModal'),
      lastfmCloseBtn: document.getElementById('lastfmCloseBtn'),
      lastfmForm: document.getElementById('lastfmForm'),
      lastfmApiKey: document.getElementById('lastfmApiKey'),
      lastfmApiSecret: document.getElementById('lastfmApiSecret'),
      lastfmUsername: document.getElementById('lastfmUsername'),
      lastfmPassword: document.getElementById('lastfmPassword'),
      lastfmLoginBtn: document.getElementById('lastfmLoginBtn'),
      lastfmLogoutBtn: document.getElementById('lastfmLogoutBtn'),
      lastfmError: document.getElementById('lastfmError'),
      lastfmInfo: document.getElementById('lastfmInfo'),
      lastfmQueueCount: document.getElementById('lastfmQueueCount'),
      // PWA インストール案内バナー（_setupInstallPrompt から参照）
      installBanner: document.getElementById('installBanner'),
      installBtn: document.getElementById('installBtn'),
      dismissInstall: document.getElementById('dismissInstall'),
    };
  }

  /**
   * イベントリスナーを登録
   */
  _bindEvents() {
    // ファイル追加
    this.el.addButton.addEventListener('click', () => this.el.fileInput.click());
    this.el.fileInput.addEventListener('change', (e) => this._handleFileSelect(e));

    // 再生コントロール
    this.el.playPauseBtn.addEventListener('click', () => this._togglePlayPause());
    this.el.prevBtn.addEventListener('click', () => this._prevTrack());
    this.el.nextBtn.addEventListener('click', () => this._nextTrack());
    this.el.stopBtn.addEventListener('click', () => this._stopPlayback());
    this.el.repeatBtn.addEventListener('click', () => this._toggleRepeat());
    this.el.shuffleBtn.addEventListener('click', () => this._toggleShuffle());

    // シークバー
    this._setupSeekBar();

    // ボリューム
    this.el.volumeSlider.addEventListener('input', (e) => {
      const vol = parseFloat(e.target.value);
      this.engine.setVolume(vol);
      this._updateVolumeIcon(vol);
    });
    this.el.volumeIcon.addEventListener('click', () => {
      const slider = this.el.volumeSlider;
      if (parseFloat(slider.value) > 0) {
        slider.dataset.prevValue = slider.value;
        slider.value = 0;
        this.engine.setVolume(0);
      } else {
        slider.value = slider.dataset.prevValue || 1;
        this.engine.setVolume(parseFloat(slider.value));
      }
      this._updateVolumeIcon(parseFloat(slider.value));
    });

    // 再生完了コールバック
    this.engine.onEnded = () => this._onTrackEnded();

    // 再生位置更新コールバック（timeupdate 由来）
    // rAF が停止する画面ロック中でも Scrobble 閾値判定を行うために使用
    this.engine.onTimeUpdate = (currentTime, duration) => {
      if (this.scrobbleManager && this.engine.state === 'playing') {
        this.scrobbleManager.onProgress(currentTime, duration)
          .catch(err => console.warn('Scrobble onProgress 失敗(timeupdate):', err));
      }
    };

    // ドラッグ＆ドロップ対応
    document.body.addEventListener('dragover', (e) => {
      e.preventDefault();
      e.dataTransfer.dropEffect = 'copy';
      document.body.classList.add('drag-over');
    });
    document.body.addEventListener('dragleave', () => {
      document.body.classList.remove('drag-over');
    });
    document.body.addEventListener('drop', (e) => {
      e.preventDefault();
      document.body.classList.remove('drag-over');
      const files = [...e.dataTransfer.files].filter(f =>
        f.type === 'audio/mpeg' || f.name.toLowerCase().endsWith('.mp3')
      );
      if (files.length > 0) this._importFiles(files);
    });
  }

  /**
   * シークバーのタッチ/マウスイベント設定
   */
  _setupSeekBar() {
    const seekBar = this.el.seekBar;

    const getPositionRatio = (e) => {
      const rect = seekBar.getBoundingClientRect();
      const clientX = e.touches ? e.touches[0].clientX : e.clientX;
      return Math.max(0, Math.min(1, (clientX - rect.left) / rect.width));
    };

    const onStart = (e) => {
      e.preventDefault();
      this.isSeeking = true;
      const ratio = getPositionRatio(e);
      this._updateSeekVisual(ratio);
    };

    const onMove = (e) => {
      if (!this.isSeeking) return;
      e.preventDefault();
      const ratio = getPositionRatio(e);
      this._updateSeekVisual(ratio);
    };

    const onEnd = (e) => {
      if (!this.isSeeking) return;
      this.isSeeking = false;
      const rect = seekBar.getBoundingClientRect();
      const clientX = e.changedTouches ? e.changedTouches[0].clientX : e.clientX;
      const ratio = Math.max(0, Math.min(1, (clientX - rect.left) / rect.width));
      const seekTime = ratio * this.engine.duration;
      this.engine.seek(seekTime);
    };

    // マウスイベント
    seekBar.addEventListener('mousedown', onStart);
    document.addEventListener('mousemove', onMove);
    document.addEventListener('mouseup', onEnd);

    // タッチイベント
    seekBar.addEventListener('touchstart', onStart, { passive: false });
    document.addEventListener('touchmove', onMove, { passive: false });
    document.addEventListener('touchend', onEnd);
  }

  /**
   * シークバーのビジュアルを更新
   * @param {number} ratio - 0.0〜1.0
   */
  _updateSeekVisual(ratio) {
    const pct = ratio * 100;
    this.el.seekProgress.style.width = `${pct}%`;
    this.el.seekHandle.style.left = `${pct}%`;
    this.el.currentTimeEl.textContent = this._formatTime(ratio * this.engine.duration);
  }

  /**
   * ファイル選択ハンドラ
   * @param {Event} event
   */
  async _handleFileSelect(event) {
    const files = [...event.target.files].filter(f =>
      f.type === 'audio/mpeg' || f.name.toLowerCase().endsWith('.mp3')
    );
    if (files.length === 0) {
      this._showToast('MP3ファイルを選択してください', 'warn');
      return;
    }
    await this._importFiles(files);
    // inputをリセット
    event.target.value = '';
  }

  /**
   * ファイルをIndexedDBにインポート
   * @param {File[]} files
   */
  async _importFiles(files) {
    this._showToast(`${files.length}件のファイルを取り込み中...`, 'info');
    let imported = 0;
    for (const file of files) {
      try {
        await this.store.addTrack(file);
        imported++;
      } catch (err) {
        console.error(`インポートエラー (${file.name}):`, err);
      }
    }
    await this._refreshPlaylist();
    this._showToast(`${imported}件のファイルを取り込みました`, 'success');
  }

  /**
   * プレイリストを更新
   */
  async _refreshPlaylist() {
    this.playlist = await this.store.getAllTracks();
    // 削除されたトラックのアートワークURLを解放
    this._cleanupArtworkUrls();
    this._renderPlaylist();
    const enabledCount = this.playlist.filter(t => !t.disabled).length;
    this.el.trackCount.textContent = `${enabledCount}/${this.playlist.length}曲`;
  }

  /**
   * 再生中のトラックに .active クラスを付与し、他から外す。
   * プレイリスト全体の DOM 再構築を避けるための軽量更新。
   * @param {string|null} trackId
   */
  _setActivePlaylistRow(trackId) {
    const el = this.el.playlistEl;
    if (!el) return;
    // 現在 active の行を外す
    const prev = el.querySelector('.playlist-item.active');
    if (prev) prev.classList.remove('active');
    // 新しい行に付ける
    if (trackId) {
      const next = el.querySelector(`.playlist-item[data-track-id="${trackId}"]`);
      if (next) next.classList.add('active');
    }
  }

  /**
   * プレイリストをレンダリング
   * - ドラッグハンドル（並び替え用）
   * - 無効化トグルボタン
   * - 削除ボタン
   */
  _renderPlaylist() {
    const el = this.el.playlistEl;
    el.innerHTML = '';

    if (this.playlist.length === 0) {
      el.innerHTML = `
        <div class="empty-playlist">
          <div class="empty-icon">🎵</div>
          <p>MP3ファイルを追加してください</p>
          <p class="empty-hint">「＋ファイルを追加」ボタンまたは<br>ドラッグ＆ドロップで追加できます</p>
        </div>
      `;
      return;
    }

    this.playlist.forEach((track, index) => {
      const item = document.createElement('div');
      const classes = ['playlist-item'];
      if (this.currentTrackId === track.id) classes.push('active');
      if (track.disabled) classes.push('disabled');
      item.className = classes.join(' ');
      item.dataset.index = index;
      item.dataset.trackId = track.id;
      // ネイティブD&D属性
      item.draggable = true;

      const sizeStr = this._formatFileSize(track.size);
      // ID3 タグがあれば表示名とアーティスト名に反映
      const tags = track.tags || {};
      const displayName = tags.title || track.name;
      const artistName = tags.artist ? ` • ${this._escapeHtml(tags.artist)}` : '';
      // アートワーク（ID3v2 APIC）があればサムネイル、なければ音符プレースホルダー
      const artworkUrl = this._getArtworkUrl(track);
      const artworkHtml = artworkUrl
        ? `<img class="track-artwork" src="${artworkUrl}" alt="" loading="lazy">`
        : `<div class="track-artwork track-artwork--placeholder"><svg viewBox="0 0 24 24" width="20" height="20" fill="currentColor"><path d="M12 3v10.55A4 4 0 1014 17V7h4V3h-6z"/></svg></div>`;
      // 無効化トグルアイコン（有効＝スピーカーON / 無効＝スピーカーOFF）
      const toggleIcon = track.disabled
        ? '<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2"><polygon points="11 5 6 9 2 9 2 15 6 15 11 19 11 5"/><line x1="23" y1="9" x2="17" y2="15"/><line x1="17" y1="9" x2="23" y2="15"/></svg>'
        : '<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2"><polygon points="11 5 6 9 2 9 2 15 6 15 11 19 11 5"/><path d="M15.54 8.46a5 5 0 010 7.07"/></svg>';
      const toggleTitle = track.disabled ? '再生を有効にする' : '再生を無効にする';

      item.innerHTML = `
        <div class="drag-handle" data-action="drag" title="ドラッグして並び替え">
          <svg viewBox="0 0 24 24" width="16" height="16" fill="currentColor">
            <circle cx="9" cy="6" r="1.5"/><circle cx="15" cy="6" r="1.5"/>
            <circle cx="9" cy="12" r="1.5"/><circle cx="15" cy="12" r="1.5"/>
            <circle cx="9" cy="18" r="1.5"/><circle cx="15" cy="18" r="1.5"/>
          </svg>
        </div>
        <div class="track-info" data-action="play" data-index="${index}">
          <span class="track-number">${index + 1}</span>
          ${artworkHtml}
          <div class="track-details">
            <span class="track-name">${this._escapeHtml(displayName)}</span>
            <span class="track-meta">${sizeStr}${artistName}</span>
          </div>
        </div>
        <button class="track-toggle" data-action="toggle" data-id="${track.id}" title="${toggleTitle}">
          ${toggleIcon}
        </button>
        <button class="track-delete" data-action="delete" data-id="${track.id}" title="削除">
          <svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2">
            <polyline points="3 6 5 6 21 6"/><path d="M19 6v14a2 2 0 01-2 2H7a2 2 0 01-2-2V6m3 0V4a2 2 0 012-2h4a2 2 0 012 2v2"/>
          </svg>
        </button>
      `;

      // トラック再生イベント
      item.querySelector('[data-action="play"]').addEventListener('click', () => {
        if (track.disabled) {
          this._showToast('このトラックは無効化されています', 'warn');
          return;
        }
        this._playTrackAtIndex(index);
      });

      // 無効化トグルイベント
      item.querySelector('[data-action="toggle"]').addEventListener('click', async (e) => {
        e.stopPropagation();
        await this._toggleTrackDisabled(track.id, !track.disabled);
      });

      // 削除イベント
      item.querySelector('[data-action="delete"]').addEventListener('click', async (e) => {
        e.stopPropagation();
        await this._deleteTrack(track.id, index);
      });

      // --- ドラッグ＆ドロップによる並び替え ---
      item.addEventListener('dragstart', (e) => {
        item.classList.add('dragging');
        e.dataTransfer.effectAllowed = 'move';
        e.dataTransfer.setData('text/plain', index.toString());
      });
      item.addEventListener('dragend', () => {
        item.classList.remove('dragging');
        // ドロップインジケーターをすべて除去
        el.querySelectorAll('.drop-above, .drop-below').forEach(
          el => el.classList.remove('drop-above', 'drop-below')
        );
      });
      item.addEventListener('dragover', (e) => {
        e.preventDefault();
        e.dataTransfer.dropEffect = 'move';
        const rect = item.getBoundingClientRect();
        const midY = rect.top + rect.height / 2;
        // 上半分にホバー → 上に挿入 / 下半分 → 下に挿入
        item.classList.remove('drop-above', 'drop-below');
        if (e.clientY < midY) {
          item.classList.add('drop-above');
        } else {
          item.classList.add('drop-below');
        }
      });
      item.addEventListener('dragleave', () => {
        item.classList.remove('drop-above', 'drop-below');
      });
      item.addEventListener('drop', async (e) => {
        e.preventDefault();
        item.classList.remove('drop-above', 'drop-below');
        const fromIndex = parseInt(e.dataTransfer.getData('text/plain'), 10);
        const rect = item.getBoundingClientRect();
        const midY = rect.top + rect.height / 2;
        let toIndex = e.clientY < midY ? index : index + 1;
        if (fromIndex === toIndex || fromIndex + 1 === toIndex) return; // 移動なし
        await this._moveTrack(fromIndex, toIndex);
      });

      // --- タッチ長押しによる並び替え ---
      this._setupTouchDrag(item, index, el);

      el.appendChild(item);
    });
  }

  /**
   * タッチデバイス向けの長押し並び替え
   * @param {HTMLElement} item - プレイリスト行要素
   * @param {number} index - 現在のインデックス
   * @param {HTMLElement} container - プレイリストコンテナ
   */
  _setupTouchDrag(item, index, container) {
    let longPressTimer = null;
    let isDragging = false;
    let startY = 0;
    let clone = null;
    let dragIndex = index;

    const handle = item.querySelector('.drag-handle');
    if (!handle) return;

    handle.addEventListener('touchstart', (e) => {
      startY = e.touches[0].clientY;
      longPressTimer = setTimeout(() => {
        isDragging = true;
        item.classList.add('dragging');
        // フローティングクローンを作成
        clone = item.cloneNode(true);
        clone.className = 'playlist-item drag-clone';
        clone.style.position = 'fixed';
        clone.style.left = '8px';
        clone.style.right = '8px';
        clone.style.top = `${startY - 24}px`;
        clone.style.zIndex = '500';
        clone.style.pointerEvents = 'none';
        document.body.appendChild(clone);
      }, 300);
    }, { passive: true });

    handle.addEventListener('touchmove', (e) => {
      if (!isDragging) {
        // 長押し判定中に動いたらキャンセル
        if (Math.abs(e.touches[0].clientY - startY) > 10) {
          clearTimeout(longPressTimer);
        }
        return;
      }
      e.preventDefault();
      const touchY = e.touches[0].clientY;
      if (clone) clone.style.top = `${touchY - 24}px`;

      // ドロップ先のハイライト
      container.querySelectorAll('.playlist-item').forEach(el => {
        el.classList.remove('drop-above', 'drop-below');
        const rect = el.getBoundingClientRect();
        if (touchY > rect.top && touchY < rect.bottom) {
          const mid = rect.top + rect.height / 2;
          el.classList.add(touchY < mid ? 'drop-above' : 'drop-below');
        }
      });
    }, { passive: false });

    const endDrag = async (e) => {
      clearTimeout(longPressTimer);
      if (!isDragging) return;
      isDragging = false;
      item.classList.remove('dragging');
      if (clone) { clone.remove(); clone = null; }

      // ドロップ先を判定
      const touchY = e.changedTouches[0].clientY;
      const items = [...container.querySelectorAll('.playlist-item')];
      items.forEach(el => el.classList.remove('drop-above', 'drop-below'));

      let toIndex = index;
      for (let i = 0; i < items.length; i++) {
        const rect = items[i].getBoundingClientRect();
        if (touchY > rect.top && touchY < rect.bottom) {
          const mid = rect.top + rect.height / 2;
          toIndex = touchY < mid ? i : i + 1;
          break;
        }
      }
      if (index !== toIndex && index + 1 !== toIndex) {
        await this._moveTrack(index, toIndex);
      }
    };

    handle.addEventListener('touchend', endDrag);
    handle.addEventListener('touchcancel', () => {
      clearTimeout(longPressTimer);
      isDragging = false;
      item.classList.remove('dragging');
      if (clone) { clone.remove(); clone = null; }
      container.querySelectorAll('.drop-above, .drop-below').forEach(
        el => el.classList.remove('drop-above', 'drop-below')
      );
    });
  }

  /**
   * トラックの並び順を移動（IndexedDBに永続化）
   * @param {number} fromIndex - 移動元インデックス
   * @param {number} toIndex - 移動先インデックス
   */
  async _moveTrack(fromIndex, toIndex) {
    // 配列を操作
    const moved = this.playlist.splice(fromIndex, 1)[0];
    const insertAt = fromIndex < toIndex ? toIndex - 1 : toIndex;
    this.playlist.splice(insertAt, 0, moved);

    // 現在再生中のトラックのインデックスを更新
    if (this.currentTrackId) {
      this.currentIndex = this.playlist.findIndex(t => t.id === this.currentTrackId);
    }

    // orderフィールドを再採番してDB保存
    const orderList = this.playlist.map((t, i) => ({ id: t.id, order: i }));
    await this.store.reorderTracks(orderList);

    // 表示更新
    await this._refreshPlaylist();
    this._showToast('並び順を変更しました', 'info');
  }

  /**
   * トラックの無効化状態をトグル
   * @param {string} id
   * @param {boolean} disabled
   */
  async _toggleTrackDisabled(id, disabled) {
    await this.store.updateTrack(id, { disabled });

    // 再生中のトラックを無効化した場合は停止
    if (disabled && this.currentTrackId === id) {
      this._stopPlayback();
      this.currentTrackId = null;
      this.currentIndex = -1;
      this.el.trackTitle.textContent = 'トラック未選択';
    }

    await this._refreshPlaylist();
    this._showToast(disabled ? 'トラックを無効化しました' : 'トラックを有効化しました', 'info');
  }

  /**
   * 指定インデックスのトラックを再生
   * @param {number} index
   */
  async _playTrackAtIndex(index) {
    if (index < 0 || index >= this.playlist.length) return;

    const track = this.playlist[index];
    // 無効化されたトラックはスキップ
    if (track.disabled) {
      this._nextEnabledTrack(index);
      return;
    }
    this.currentIndex = index;
    this.currentTrackId = track.id;

    // UI更新（ID3 タグ優先の表示）
    const tags = track.tags || {};
    const displayTitle = tags.title || track.name;
    const displayArtist = tags.artist ? ` - ${tags.artist}` : '';
    this.el.trackTitle.textContent = displayTitle + displayArtist;
    // プレイリスト全体は再描画せず、active クラスのみ差し替える。
    // 全再描画すると行ごとの D&D・タッチイベントリスナーが全件作り直され、
    // 曲数×リスナー数の再登録コストが毎曲切替で発生するため。
    this._setActivePlaylistRow(track.id);
    this._showToast(`再生中: ${displayTitle}`, 'info');

    try {
      // AudioEngine初期化（初回のみ、ユーザー操作後に行う）
      if (!this.engine._decodeCtx) {
        await this.engine.init();
        // Wasmステータス更新
        if (this.engine.wasmProcessor && this.engine.wasmProcessor.ready) {
          this.el.wasmStatus.textContent = 'Wasm: Active';
          this.el.wasmStatus.classList.add('active');
        }
      }
      await this.engine.resume();

      // オーディオデータ取得・デコード
      const data = await this.store.getTrackData(track.id);
      await this.engine.loadAudio(data);

      // 再生開始
      await this.engine.play(0);
      this._updatePlayPauseButton();
      this.el.durationEl.textContent = this._formatTime(this.engine.duration);

      // Media Session更新
      this._updateMediaSession(track);

      // Last.fm Scrobble: 再生開始を通知（Now Playing 送信 + 内部状態初期化）
      if (this.scrobbleManager) {
        const info = this._buildScrobbleInfo(track);
        info.duration = this.engine.duration;
        // 再生直後にユーザーへ Scrobble 可否を明示
        this._notifyScrobbleEligibility(info);
        // 非同期だが完了を待たずに再生継続（ネットワーク遅延で再生をブロックさせない）
        this.scrobbleManager.onTrackStart(info).catch(err =>
          console.warn('Scrobble onTrackStart 失敗:', err)
        );
      } else {
        // scrobbleManager が null の場合はユーザーへ原因を通知
        // （通常は _initLastFm の初期化失敗が唯一の理由）
        console.warn('[Last.fm] scrobbleManager 未初期化のため Scrobble 機能停止中');
        this._showToast('Last.fm 機能が初期化されていません', 'warn');
      }

      // アニメーションループ開始
      this._startAnimationLoop();
    } catch (err) {
      console.error('再生エラー:', err);
      this._showToast('再生に失敗しました: ' + err.message, 'error');
    }
  }

  /**
   * 再生/一時停止切り替え
   */
  async _togglePlayPause() {
    if (!this.engine._decodeCtx) {
      // 未初期化の場合、最初の有効トラックを再生
      const enabled = this._getEnabledTracks();
      if (enabled.length > 0) {
        await this._playTrackAtIndex(enabled[0].index);
      }
      return;
    }
    await this.engine.resume();
    await this.engine.togglePlayPause();
    this._updatePlayPauseButton();
    if (this.engine.state === 'playing') {
      this._startAnimationLoop();
    }
  }

  /**
   * 有効なトラックのみのリストを返す
   * @returns {Array<{track: object, index: number}>}
   */
  _getEnabledTracks() {
    return this.playlist
      .map((track, index) => ({ track, index }))
      .filter(({ track }) => !track.disabled);
  }

  /**
   * 指定インデックスから次の有効トラックを再生
   * @param {number} fromIndex - 起点インデックス
   */
  _nextEnabledTrack(fromIndex) {
    const len = this.playlist.length;
    for (let i = 1; i <= len; i++) {
      const idx = (fromIndex + i) % len;
      if (!this.playlist[idx].disabled) {
        this._playTrackAtIndex(idx);
        return;
      }
    }
    // 全て無効の場合
    this._showToast('有効なトラックがありません', 'warn');
  }

  /**
   * 前のトラック（無効トラックをスキップ）
   */
  _prevTrack() {
    const enabled = this._getEnabledTracks();
    if (enabled.length === 0) return;
    // 再生位置が3秒以上なら先頭に戻す
    if (this.engine.currentTime > 3) {
      this.engine.seek(0);
      return;
    }
    // 現在位置から前方向の有効トラックを探す
    const len = this.playlist.length;
    for (let i = 1; i <= len; i++) {
      const idx = (this.currentIndex - i + len) % len;
      if (!this.playlist[idx].disabled) {
        this._playTrackAtIndex(idx);
        return;
      }
    }
  }

  /**
   * 次のトラック（無効トラックをスキップ）
   */
  _nextTrack() {
    const enabled = this._getEnabledTracks();
    if (enabled.length === 0) return;

    if (this.shuffle) {
      // シャッフル: 有効トラックからランダム選択
      const candidates = enabled.filter(({ index }) => index !== this.currentIndex);
      if (candidates.length === 0) {
        // 有効が1曲だけの場合はそれを再生
        this._playTrackAtIndex(enabled[0].index);
        return;
      }
      const pick = candidates[Math.floor(Math.random() * candidates.length)];
      this._playTrackAtIndex(pick.index);
    } else {
      // 通常: 次方向の有効トラックを探す
      this._nextEnabledTrack(this.currentIndex);
    }
  }

  /**
   * 停止
   */
  _stopPlayback() {
    this.engine.stop();
    this._updatePlayPauseButton();
    this._stopAnimationLoop();
    this._resetSeekBar();
  }

  /**
   * トラック再生完了時
   */
  _onTrackEnded() {
    // Last.fm Scrobble: 最後まで再生された可能性が高いので補完送信
    if (this.scrobbleManager) {
      const played = this.engine.duration; // ended 時点では currentTime が 0 に戻ることがある
      this.scrobbleManager.onTrackEnd(played, this.engine.duration).catch(err =>
        console.warn('Scrobble onTrackEnd 失敗:', err)
      );
    }
    if (this.repeat) {
      this._playTrackAtIndex(this.currentIndex);
    } else {
      const enabled = this._getEnabledTracks();
      // 現在のトラックが有効リスト内で最後かどうかチェック
      const currentEnabledIdx = enabled.findIndex(({ index }) => index === this.currentIndex);
      const hasNext = this.shuffle || currentEnabledIdx < enabled.length - 1;
      if (hasNext && enabled.length > 0) {
        this._nextTrack();
      } else {
        this._updatePlayPauseButton();
        this._stopAnimationLoop();
        this._resetSeekBar();
      }
    }
  }

  /**
   * リピートモード切替
   */
  _toggleRepeat() {
    this.repeat = !this.repeat;
    this.el.repeatBtn.classList.toggle('active', this.repeat);
  }

  /**
   * シャッフルモード切替
   */
  _toggleShuffle() {
    this.shuffle = !this.shuffle;
    this.el.shuffleBtn.classList.toggle('active', this.shuffle);
  }

  /**
   * トラック削除
   * @param {string} id
   * @param {number} index
   */
  async _deleteTrack(id, index) {
    // 再生中のトラックを削除する場合は停止
    if (this.currentTrackId === id) {
      this._stopPlayback();
      this.currentTrackId = null;
      this.currentIndex = -1;
      this.el.trackTitle.textContent = 'トラック未選択';
    } else if (index < this.currentIndex) {
      this.currentIndex--;
    }
    await this.store.deleteTrack(id);
    await this._refreshPlaylist();
    this._showToast('トラックを削除しました', 'info');
  }

  /**
   * 再生/一時停止ボタンの表示更新
   */
  _updatePlayPauseButton() {
    const btn = this.el.playPauseBtn;
    const isPlaying = this.engine.state === 'playing';
    btn.innerHTML = isPlaying
      ? '<svg viewBox="0 0 24 24" width="28" height="28" fill="currentColor"><rect x="6" y="4" width="4" height="16"/><rect x="14" y="4" width="4" height="16"/></svg>'
      : '<svg viewBox="0 0 24 24" width="28" height="28" fill="currentColor"><polygon points="5,3 19,12 5,21"/></svg>';
    btn.setAttribute('aria-label', isPlaying ? '一時停止' : '再生');

    // Media Session状態更新
    if ('mediaSession' in navigator) {
      navigator.mediaSession.playbackState = isPlaying ? 'playing' : 'paused';
    }
  }

  /**
   * ボリュームアイコン更新
   * @param {number} vol
   */
  _updateVolumeIcon(vol) {
    const icon = this.el.volumeIcon;
    if (vol === 0) {
      icon.innerHTML = '<svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" stroke-width="2"><polygon points="11 5 6 9 2 9 2 15 6 15 11 19 11 5"/><line x1="23" y1="9" x2="17" y2="15"/><line x1="17" y1="9" x2="23" y2="15"/></svg>';
    } else if (vol < 0.5) {
      icon.innerHTML = '<svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" stroke-width="2"><polygon points="11 5 6 9 2 9 2 15 6 15 11 19 11 5"/><path d="M15.54 8.46a5 5 0 010 7.07"/></svg>';
    } else {
      icon.innerHTML = '<svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" stroke-width="2"><polygon points="11 5 6 9 2 9 2 15 6 15 11 19 11 5"/><path d="M19.07 4.93a10 10 0 010 14.14"/><path d="M15.54 8.46a5 5 0 010 7.07"/></svg>';
    }
  }

  /**
   * Media Session の ActionHandler を一度だけ登録する。
   * ハンドラはインスタンスメソッドに固定で副作用がないため、
   * 曲切り替えごとに再登録する必要はない。init() から1回だけ呼ぶ。
   */
  _bindMediaSessionHandlers() {
    if (!('mediaSession' in navigator)) return;
    const ms = navigator.mediaSession;
    ms.setActionHandler('play', () => this._togglePlayPause());
    ms.setActionHandler('pause', () => this._togglePlayPause());
    ms.setActionHandler('previoustrack', () => this._prevTrack());
    ms.setActionHandler('nexttrack', () => this._nextTrack());
    ms.setActionHandler('stop', () => this._stopPlayback());
    try {
      ms.setActionHandler('seekto', (details) => {
        if (details.seekTime !== undefined) {
          this.engine.seek(details.seekTime);
        }
      });
    } catch (_) {
      // seekto 非対応ブラウザでは無視
    }
  }

  /**
   * Media Session API設定（ロック画面コントロール）
   * @param {object} track
   */
  _updateMediaSession(track) {
    if (!('mediaSession' in navigator)) return;

    // アートワークがあればロック画面にも表示されるように渡す
    const artworkUrl = this._getArtworkUrl(track);
    const artworkList = artworkUrl
      ? [{ src: artworkUrl, sizes: '512x512', type: track.artwork.mimeType || 'image/jpeg' }]
      : [];

    // ID3 タグがあればそれを優先してロック画面表示に使用
    const tags = track.tags || {};
    navigator.mediaSession.metadata = new MediaMetadata({
      title: tags.title || track.name,
      artist: tags.artist || 'PWA MP3 Player',
      album: tags.album || 'ローカルライブラリ',
      artwork: artworkList,
    });

    // 曲切り替え直後にロック画面の再生位置バーを先頭へリセットする。
    //
    // 【背景】
    // iOS ロック画面では MediaSession の setPositionState の値を保持し続ける。
    // 1 曲目終了時に position=duration のまま残っていると、2 曲目が始まっても
    // progress bar が最後の位置のまま表示される（iOS の仕様）。
    // ここで明示的に duration を新しい曲のものへ更新し、position=0 を
    // 送ることでバーを先頭に戻す。
    //
    // engine.duration が 0 の場合（loadAudio 前）は setPositionState が
    // InvalidStateError を投げるため、duration>0 の時のみ実行。
    if (navigator.mediaSession.setPositionState && this.engine.duration > 0) {
      try {
        navigator.mediaSession.setPositionState({
          duration: this.engine.duration,
          playbackRate: 1,
          position: 0,
        });
      } catch (_) {
        // 値が不正な場合などは無視（直後の定期更新で上書きされる）
      }
    }
  }

  // ============================================================
  // ビジュアライザー
  // ============================================================

  /**
   * ビジュアライザーキャンバスを初期化
   */
  _initVisualizer() {
    const canvas = this.el.visualizer;
    if (!canvas) return;
    this.vizCtx = canvas.getContext('2d');
    /**
     * ビジュアライザの描画時に使う定数キャッシュ。
     * キャンバスサイズは resize 時のみ変わるので、毎フレーム再計算しない。
     * @type {{bins:number, barWidth:number, gap:number, baseHues:Float32Array}}
     */
    this._vizGeom = null;
    this._resizeCanvas();
    window.addEventListener('resize', () => this._resizeCanvas());
  }

  /**
   * キャンバスサイズをリサイズし、描画に使う幾何パラメータ(_vizGeom)を更新する。
   */
  _resizeCanvas() {
    const canvas = this.el.visualizer;
    if (!canvas) return;
    const rect = canvas.parentElement.getBoundingClientRect();
    canvas.width = rect.width * (window.devicePixelRatio || 1);
    canvas.height = rect.height * (window.devicePixelRatio || 1);
    canvas.style.width = rect.width + 'px';
    canvas.style.height = rect.height + 'px';

    // _drawVisualizer が使う不変パラメータをここで1回だけ計算。
    const bins = 64;
    const unit = canvas.width / bins;
    const baseHues = new Float32Array(bins);
    for (let i = 0; i < bins; i++) baseHues[i] = 220 + (i / bins) * 60;
    this._vizGeom = {
      bins,
      barWidth: unit * 0.8,
      gap: unit * 0.2,
      baseHues,
    };
  }

  /**
   * アニメーションループ開始
   */
  _startAnimationLoop() {
    if (this.animationFrameId) return;
    const loop = () => {
      this.animationFrameId = requestAnimationFrame(loop);
      this._updateUI();
    };
    loop();
  }

  /**
   * アニメーションループ停止
   */
  _stopAnimationLoop() {
    if (this.animationFrameId) {
      cancelAnimationFrame(this.animationFrameId);
      this.animationFrameId = null;
    }
  }

  /**
   * UI更新（毎フレーム）
   */
  _updateUI() {
    // シークバー更新
    if (!this.isSeeking && this.engine.duration > 0) {
      const ratio = this.engine.currentTime / this.engine.duration;
      const pct = Math.min(ratio * 100, 100);
      this.el.seekProgress.style.width = `${pct}%`;
      this.el.seekHandle.style.left = `${pct}%`;
      this.el.currentTimeEl.textContent = this._formatTime(this.engine.currentTime);
    }

    // 同フレーム内で Spectrum/RMS/Peak を計算するため、PCM サンプルは
    // 1 回だけ取得して使い回す。engine 側は内部バッファを返すので追加の
    // ヒープ割り当ては発生しない。
    const samples = (this.engine.state === 'playing' && this.engine.pcmBuffer)
      ? this.engine._getCurrentSamples(2048)
      : null;

    // ビジュアライザー描画
    this._drawVisualizer(samples);

    // レベルメーター更新
    this._updateLevelMeter(samples);

    // Media Session位置情報更新（30フレームに1回）
    // ※ Scrobble 閾値判定は timeupdate イベント側に一本化したためここでは行わない。
    //   rAF は iOS ロック画面で停止するが、timeupdate は停止中も発火するため
    //   バックグラウンド再生中の Scrobble 判定にも耐えられる。
    this._frameCount++;
    if (this._frameCount % 30 === 0) {
      this._updateMediaSessionPosition();
    }
  }

  /**
   * ビジュアライザー描画
   * @param {Float32Array|null} samples - 現フレームの PCM サンプル（非再生時は null）
   */
  _drawVisualizer(samples) {
    const ctx = this.vizCtx;
    if (!ctx || !this._vizGeom) return;

    const canvas = ctx.canvas;
    const w = canvas.width;
    const h = canvas.height;
    const { bins, barWidth, gap, baseHues } = this._vizGeom;

    // 背景クリア
    ctx.fillStyle = 'rgba(10, 10, 30, 0.3)';
    ctx.fillRect(0, 0, w, h);

    // スペクトラム計算（samples が無い＝非再生時は 0 埋め）
    const spectrum = samples
      ? this.engine.computeSpectrumFrom(samples, bins)
      : new Float32Array(bins);
    const stride = barWidth + gap;

    for (let i = 0; i < bins; i++) {
      // 値を 0-1 に正規化（Wasm DFT 出力のスケール調整）
      let value = spectrum[i];
      if (value > 1) value = Math.min(value * 4, 1);
      const barHeight = value * h * 0.9;

      const x = i * stride;
      const y = h - barHeight;

      const hue = baseHues[i];
      const lightness = 40 + value * 30;
      ctx.fillStyle = `hsl(${hue}, 80%, ${lightness}%)`;
      ctx.fillRect(x, y, barWidth, barHeight);

      // 頂点マーカー
      ctx.fillStyle = `hsl(${hue}, 90%, 70%)`;
      ctx.fillRect(x, y - 2, barWidth, 2);
    }
  }

  /**
   * レベルメーター更新
   * @param {Float32Array|null} samples - 現フレームの PCM サンプル（非再生時は null）
   */
  _updateLevelMeter(samples) {
    const rms = samples ? this.engine.computeRMSFrom(samples) : 0;
    const peak = samples ? this.engine.computePeakFrom(samples) : 0;

    // RMSをdBに変換（-60dB〜0dBの範囲で表示）
    const rmsDb = rms > 0 ? 20 * Math.log10(rms) : -60;
    const peakDb = peak > 0 ? 20 * Math.log10(peak) : -60;

    const rmsPercent = Math.max(0, Math.min(100, ((rmsDb + 60) / 60) * 100));
    const peakPercent = Math.max(0, Math.min(100, ((peakDb + 60) / 60) * 100));

    if (this.el.rmsLevel) this.el.rmsLevel.style.width = `${rmsPercent}%`;
    if (this.el.peakLevel) this.el.peakLevel.style.width = `${peakPercent}%`;
  }

  /**
   * Media Session再生位置更新
   */
  _updateMediaSessionPosition() {
    if (!('mediaSession' in navigator) || !navigator.mediaSession.setPositionState) return;
    if (this.engine.duration <= 0) return;
    try {
      navigator.mediaSession.setPositionState({
        duration: this.engine.duration,
        playbackRate: 1,
        position: Math.min(this.engine.currentTime, this.engine.duration),
      });
    } catch (_) {
      // 無視
    }
  }

  /**
   * シークバーリセット
   */
  _resetSeekBar() {
    this.el.seekProgress.style.width = '0%';
    this.el.seekHandle.style.left = '0%';
    this.el.currentTimeEl.textContent = '0:00';
  }

  // ============================================================
  // PWAインストールプロンプト
  // ============================================================

  _setupInstallPrompt() {
    /** @type {Event|null} */
    this.deferredPrompt = null;

    // 要素はすべて _cacheElements でキャッシュ済み。都度 getElementById しない。
    const { installBanner, installBtn, dismissInstall } = this.el;

    window.addEventListener('beforeinstallprompt', (e) => {
      e.preventDefault();
      this.deferredPrompt = e;
      if (installBanner) installBanner.classList.add('show');
    });

    if (installBtn) {
      installBtn.addEventListener('click', async () => {
        if (!this.deferredPrompt) return;
        this.deferredPrompt.prompt();
        await this.deferredPrompt.userChoice;
        this.deferredPrompt = null;
        if (installBanner) installBanner.classList.remove('show');
      });
    }

    if (dismissInstall) {
      dismissInstall.addEventListener('click', () => {
        if (installBanner) installBanner.classList.remove('show');
      });
    }
  }

  // ============================================================
  // ユーティリティ
  // ============================================================

  /**
   * 秒数を mm:ss 形式にフォーマット
   * @param {number} seconds
   * @returns {string}
   */
  _formatTime(seconds) {
    if (!isFinite(seconds) || seconds < 0) return '0:00';
    const m = Math.floor(seconds / 60);
    const s = Math.floor(seconds % 60);
    return `${m}:${s.toString().padStart(2, '0')}`;
  }

  /**
   * ファイルサイズをフォーマット
   * @param {number} bytes
   * @returns {string}
   */
  _formatFileSize(bytes) {
    if (bytes < 1024) return bytes + ' B';
    if (bytes < 1024 * 1024) return (bytes / 1024).toFixed(1) + ' KB';
    return (bytes / (1024 * 1024)).toFixed(1) + ' MB';
  }

  /**
   * HTMLエスケープ
   * @param {string} str
   * @returns {string}
   */
  _escapeHtml(str) {
    const div = document.createElement('div');
    div.textContent = str;
    return div.innerHTML;
  }

  // ============================================================
  // Last.fm Scrobble 統合
  //
  // 【概要】
  // LastFmClient (認証) と ScrobbleManager (再生連動) を初期化し、
  // UIボタン・モーダル・フォームをバインドする。
  // 未認証ならすべて no-op となり、通常のMP3プレーヤーとして動作する。
  // ============================================================

  /**
   * Last.fm 連携の初期化。
   * ScrobbleQueue(IndexedDB) を開き、ScrobbleManager を生成。
   * オンラインかつ認証済みならキューを自動フラッシュ。
   */
  async _initLastFm() {
    // LastFmClient / ScrobbleQueue が未ロードなら機能を無効化
    if (!this.lastfmClient
        || typeof ScrobbleQueue === 'undefined'
        || typeof ScrobbleManager === 'undefined') {
      console.warn('Last.fm モジュール未ロード、連携機能は無効');
      return;
    }

    try {
      const queue = new ScrobbleQueue();
      await queue.init();
      this.scrobbleManager = new ScrobbleManager(this.lastfmClient, queue);
      // Scrobble 関連イベントをトースト・UIに反映
      this.scrobbleManager.onStatusChange = (status, extra) =>
        this._onScrobbleStatus(status, extra);
    } catch (err) {
      // 以前は silently fail していたが、サイレントフェイルは原因特定を
      // 困難にするため、必ずユーザーへ通知する。
      console.error('[Last.fm] ScrobbleManager 初期化失敗:', err);
      this.scrobbleManager = null;
      this._showToast(
        `Last.fm 初期化エラー: ${err.message || err}`,
        'error'
      );
    }

    // UI バインド（モーダル制御・フォーム送信・ログアウト）
    this._bindLastFmEvents();
    this._updateLastFmUI();

    // 認証済みならオンライン時にキューを送信試行
    if (this.lastfmClient.isAuthenticated() && navigator.onLine && this.scrobbleManager) {
      try {
        const { sent, remaining } = await this.scrobbleManager.flushQueue();
        if (sent > 0) {
          this._showToast(`Last.fm: ${sent}件のScrobbleを送信しました`, 'success');
        }
        if (remaining > 0) {
          this._showToast(`Last.fm: 未送信 ${remaining}件`, 'warn');
        }
      } catch (err) {
        console.warn('起動時フラッシュ失敗:', err);
      }
    }
  }

  /**
   * Last.fm 関連のUIイベントをバインドする。
   * - ヘッダーのLast.fmボタン → モーダル表示
   * - モーダル閉じる
   * - ログインフォーム送信
   * - ログアウト
   */
  _bindLastFmEvents() {
    if (this.el.lastfmBtn) {
      this.el.lastfmBtn.addEventListener('click', () => this._openLastFmModal());
    }
    if (this.el.lastfmCloseBtn) {
      this.el.lastfmCloseBtn.addEventListener('click', () => this._closeLastFmModal());
    }
    // モーダル背景クリックで閉じる
    if (this.el.lastfmModal) {
      this.el.lastfmModal.addEventListener('click', (e) => {
        if (e.target === this.el.lastfmModal) this._closeLastFmModal();
      });
    }
    if (this.el.lastfmForm) {
      this.el.lastfmForm.addEventListener('submit', (e) => {
        e.preventDefault();
        this._handleLastFmLogin();
      });
    }
    if (this.el.lastfmLogoutBtn) {
      this.el.lastfmLogoutBtn.addEventListener('click', () => this._handleLastFmLogout());
    }
  }

  /** Last.fm モーダルを開く */
  async _openLastFmModal() {
    if (!this.el.lastfmModal) return;
    // エラー表示クリア
    if (this.el.lastfmError) {
      this.el.lastfmError.textContent = '';
      this.el.lastfmError.classList.remove('visible');
    }
    // 認証済みの場合はフォームを隠して情報表示、未認証はフォームを表示
    const isAuth = this.lastfmClient && this.lastfmClient.isAuthenticated();
    if (this.el.lastfmForm) this.el.lastfmForm.style.display = isAuth ? 'none' : '';
    if (this.el.lastfmInfo) this.el.lastfmInfo.style.display = isAuth ? '' : 'none';
    if (isAuth && this.el.lastfmInfo) {
      const user = this.lastfmClient.username || '(unknown)';
      let queueCount = 0;
      if (this.scrobbleManager) {
        try { queueCount = await this.scrobbleManager.queue.count(); } catch (_) {}
      }
      if (this.el.lastfmQueueCount) {
        this.el.lastfmQueueCount.textContent = String(queueCount);
      }
      const nameEl = this.el.lastfmInfo.querySelector('[data-role="username"]');
      if (nameEl) nameEl.textContent = user;
    }
    this.el.lastfmModal.classList.add('show');
  }

  /** Last.fm モーダルを閉じる */
  _closeLastFmModal() {
    if (!this.el.lastfmModal) return;
    this.el.lastfmModal.classList.remove('show');
    // パスワード欄は常にクリア
    if (this.el.lastfmPassword) this.el.lastfmPassword.value = '';
  }

  /**
   * Last.fm ログイン処理。
   * 入力内容を検証し、auth.getMobileSession を呼び出してセッション取得。
   */
  async _handleLastFmLogin() {
    if (!this.lastfmClient) return;
    const apiKey = (this.el.lastfmApiKey?.value || '').trim();
    const apiSecret = (this.el.lastfmApiSecret?.value || '').trim();
    const username = (this.el.lastfmUsername?.value || '').trim();
    const password = this.el.lastfmPassword?.value || '';
    const errEl = this.el.lastfmError;
    const showErr = (msg) => {
      if (errEl) { errEl.textContent = msg; errEl.classList.add('visible'); }
    };
    if (!apiKey || !apiSecret || !username || !password) {
      showErr('すべての項目を入力してください');
      return;
    }
    if (this.el.lastfmLoginBtn) this.el.lastfmLoginBtn.disabled = true;
    try {
      await this.lastfmClient.authenticate({ apiKey, apiSecret, username, password });
      // 認証成功後、パスワードは即座にメモリから破棄
      if (this.el.lastfmPassword) this.el.lastfmPassword.value = '';
      this._showToast(`Last.fm: ${this.lastfmClient.username} としてログインしました`, 'success');
      this._closeLastFmModal();
      this._updateLastFmUI();
      // 認証直後にキューを送信試行
      if (this.scrobbleManager && navigator.onLine) {
        const { sent } = await this.scrobbleManager.flushQueue();
        if (sent > 0) {
          this._showToast(`Last.fm: ${sent}件のScrobbleを送信しました`, 'success');
        }
      }
    } catch (err) {
      console.error('Last.fm 認証失敗:', err);
      showErr(err.message || '認証に失敗しました');
    } finally {
      if (this.el.lastfmLoginBtn) this.el.lastfmLoginBtn.disabled = false;
    }
  }

  /**
   * Last.fm ログアウト処理。
   * セッション情報を破棄して UI を初期化する。オフラインキューは保持。
   */
  _handleLastFmLogout() {
    if (!this.lastfmClient) return;
    this.lastfmClient.logout();
    this._showToast('Last.fm からログアウトしました', 'info');
    this._closeLastFmModal();
    this._updateLastFmUI();
  }

  /**
   * Last.fm 連携状態に応じてヘッダーのボタン表示を更新する。
   * 純粋な DOM 更新のみで非同期処理は含まないため同期関数として定義する。
   */
  _updateLastFmUI() {
    if (!this.el.lastfmStatus || !this.el.lastfmBtn) return;
    const isAuth = this.lastfmClient && this.lastfmClient.isAuthenticated();
    if (isAuth) {
      this.el.lastfmStatus.textContent = `Last.fm: ${this.lastfmClient.username}`;
      this.el.lastfmBtn.classList.add('active');
      this.el.lastfmBtn.setAttribute('aria-label', 'Last.fm 設定');
    } else {
      this.el.lastfmStatus.textContent = 'Last.fm: 未ログイン';
      this.el.lastfmBtn.classList.remove('active');
      this.el.lastfmBtn.setAttribute('aria-label', 'Last.fm にログイン');
    }
  }

  /**
   * ScrobbleManager からの状態通知をトースト/UIに反映する。
   * 原因追跡のためすべてのイベントを可視化する。
   * @param {string} status
   * @param {object} extra
   */
  _onScrobbleStatus(status, extra) {
    switch (status) {
      case 'scrobbled':
        this._showToast(
          `Last.fm: Scrobble送信 (${extra.entry.artist} - ${extra.entry.track})`,
          'success'
        );
        break;
      case 'queued':
        this._showToast(
          `Last.fm: オフラインキューに保存 (${extra.entry.artist} - ${extra.entry.track})`,
          'info'
        );
        break;
      case 'flushed':
        if (extra.sent > 0) {
          this._showToast(`Last.fm: キューから ${extra.sent} 件送信`, 'success');
        }
        break;
      case 'online':
      case 'offline':
        // オンライン/オフライン状態はヘッダー表示で伝わるのでトーストは出さない
        break;
      case 'error':
        console.warn('[Last.fm] エラー:', extra.error);
        this._showToast(
          `Last.fm: エラー - ${extra.error?.message || 'unknown'}`,
          'error'
        );
        break;
    }
  }

  /**
   * 再生開始時に Scrobble 対象か否かをユーザーに通知する。
   * 原因不明の「なぜ Scrobble されないのか」を可視化する。
   * @param {object} info - _buildScrobbleInfo で生成した情報
   */
  _notifyScrobbleEligibility(info) {
    if (!this.lastfmClient) return;
    if (!this.lastfmClient.isAuthenticated()) {
      this._showToast('Last.fm: 未ログインのため Scrobble されません', 'warn');
      return;
    }
    const artist = (info.artist || '').trim();
    const track = (info.track || '').trim();
    if (!artist || !track) {
      this._showToast(
        `Last.fm: ${!artist ? 'アーティスト' : '曲名'}情報がないため Scrobble されません`,
        'warn'
      );
      return;
    }
    if (!isFinite(info.duration) || info.duration < 30) {
      this._showToast('Last.fm: 曲が短すぎるため Scrobble されません (30秒未満)', 'warn');
      return;
    }
    // 送信条件を満たす（実際の送信は閾値到達時）
    const half = Math.round(info.duration * 0.5);
    const threshold = Math.min(half, 240);
    this._showToast(
      `Last.fm: ${Math.floor(threshold / 60)}:${String(threshold % 60).padStart(2, '0')} 再生で Scrobble 対象`,
      'info'
    );
  }

  /**
   * 現在再生中トラックから Scrobble 用メタ情報を組み立てる。
   * Last.fm API の必須フィールドは artist / track。
   * tag からタイトル/アーティストが取れない場合、ファイル名を曲名として使う。
   * @param {object} track - playlist 内のトラックオブジェクト
   * @returns {object} scrobble info
   */
  _buildScrobbleInfo(track) {
    const tags = track.tags || {};
    // タイトルは ID3 → なければファイル名（拡張子除去済みの track.name）
    const title = (tags.title || track.name || '').trim();
    const artist = (tags.artist || '').trim();
    return {
      track: title,
      artist,
      album: tags.album || undefined,
      albumArtist: tags.albumArtist || undefined,
      trackNumber: tags.trackNumber || undefined,
      mbid: tags.mbid || undefined,
      // duration はエンジンからセットする（呼び出し側で補完）
    };
  }

  /**
   * トースト通知を表示（キュー方式）。
   *
   * 【設計方針】
   * 単一の DOM 要素を使い回す実装だが、メッセージをキューに積み、
   * 1件ずつ順番に表示する。これにより直前のトーストが瞬時に
   * 上書きされて読めない問題を回避する。
   *
   * 【表示タイミング】
   * - アクティブ時: 現在表示中のトーストが終わるまで待機
   * - 表示時間: 2.2秒（show）+ 0.25秒（fade）= 約2.5秒/件
   *
   * @param {string} message
   * @param {'info'|'success'|'warn'|'error'} type
   */
  _showToast(message, type = 'info') {
    const toast = this.el.toast;
    if (!toast) return;
    if (!this._toastQueue) this._toastQueue = [];
    this._toastQueue.push({ message, type });
    // 既に表示中であればキューに積むだけ。表示完了時に次が再開される
    if (this._toastActive) return;
    this._processToastQueue();
  }

  /**
   * トーストキューを1件ずつ処理する内部メソッド。
   */
  _processToastQueue() {
    const toast = this.el.toast;
    if (!toast) return;
    if (!this._toastQueue || this._toastQueue.length === 0) {
      this._toastActive = false;
      return;
    }
    this._toastActive = true;
    const { message, type } = this._toastQueue.shift();
    toast.textContent = message;
    toast.className = `toast show ${type}`;
    clearTimeout(this._toastTimeout);
    // 2.2秒表示 → 0.25秒フェードアウト → 次を処理
    this._toastTimeout = setTimeout(() => {
      toast.classList.remove('show');
      setTimeout(() => this._processToastQueue(), 250);
    }, 2200);
  }
}

// ============================================================
// アプリケーション起動
// ============================================================
document.addEventListener('DOMContentLoaded', () => {
  const app = new PlayerUI();
  app.init();

  // Service Worker登録
  if ('serviceWorker' in navigator) {
    navigator.serviceWorker.register('./sw.js').then((reg) => {
      console.log('Service Worker登録完了:', reg.scope);
    }).catch((err) => {
      console.warn('Service Worker登録失敗:', err);
    });
  }
});
