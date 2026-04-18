# PWA MP3 Player with Last.fm Support

WebAssembly を活用した高性能 PWA（Progressive Web App）MP3プレイヤー。  
GitHub Pages などの静的ホスティングで配信でき、iPhone・Android のホーム画面にインストールしてオフラインで再生できます。  
Last.fm アカウントと連携した Scrobble（再生履歴送信）にも対応しています。

---

## 主な機能

| 機能 | 説明 |
|---|---|
| **オフライン再生** | Service Worker によるキャッシュで、ネットワークなしでも動作 |
| **ロック画面再生** | `<audio>` 要素による直接再生で iOS/Android ロック画面でも継続 |
| **ロック画面コントロール** | Media Session API で再生・一時停止・前後スキップ・シークを操作可能 |
| **ライブラリ管理** | IndexedDB に MP3 を永続保存。アプリを閉じても曲が残る |
| **ID3v2 メタデータ抽出** | タイトル・アーティスト・アルバム・アルバムアーティスト・トラック番号・年・ジャンル・MBID を自動抽出 |
| **アートワーク表示** | ID3v2 タグ（APIC フレーム）からアルバムアートを自動抽出・表示 |
| **スペクトラム表示** | DFT（離散フーリエ変換）による周波数スペクトラムをビジュアライザーで表示 |
| **RMS / Peak メーター** | WebAssembly で高速計算したレベルメーターをリアルタイム表示 |
| **プレイリスト並び替え** | ドラッグ＆ドロップ（PC）/ 長押しドラッグ（iOS）で曲順を変更 |
| **再生無効化フラグ** | 特定の曲を一時的に再生リストから除外できるトグル機能 |
| **シャッフル / リピート** | ランダム再生と1曲リピートに対応 |
| **Last.fm Scrobble** | Last.fm API v2.0 で再生履歴を送信（Now Playing + Scrobble） |
| **オフライン Scrobble キュー** | オフライン時に Scrobble を IndexedDB に蓄積し、オンライン復帰時に自動送信 |
| **PWA インストール** | ホーム画面に追加してネイティブアプリのように使用可能 |

---

## デモ・使い方

### インストール方法（iPhone / iOS）

1. Safari でこのアプリのURLを開く
2. 画面下部の「共有」ボタン（□↑）をタップ
3. 「ホーム画面に追加」を選択
4. 「追加」をタップ

> **Note**: iOS では Safari からのみ PWA のインストールが可能です。Chrome などの他のブラウザからはインストールできません。

### インストール方法（Android）

1. Chrome でURLを開く
2. 画面下部に表示される「ホーム画面に追加」バナーをタップ
3. または Chrome メニュー → 「アプリをインストール」

### MP3 ファイルの追加

- **「+ ファイルを追加」ボタン**: iPhone の「ファイル」アプリや写真アプリから MP3 を選択
- **ドラッグ＆ドロップ**: PC 上でブラウザウィンドウに MP3 ファイルをドロップ
- **複数ファイル対応**: 一度に複数の MP3 を追加可能

### Last.fm 連携（任意）

1. ヘッダー右上の「Last.fm」ボタンをタップしてモーダルを開く
2. Last.fm で発行した **API Key** / **API Secret** / **ユーザー名** / **パスワード** を入力してログイン
3. 以降、30秒以上の曲を 50% 以上または 4分以上再生すると自動で Scrobble 送信
4. オフライン時はローカル（IndexedDB）に蓄積され、オンライン復帰時に自動送信
5. ログインしない場合は通常の MP3 プレイヤーとして動作（Scrobble 機能は無効）

> **Note**: Last.fm API Key / Secret は [Last.fm API Accounts](https://www.last.fm/api/accounts) から取得できます。認証情報はブラウザの localStorage に保存され、サーバーには送信されません。

---

## 技術仕様

### アーキテクチャ

```
┌───────────────────────────────────────────────────────────────────┐
│ ブラウザ                                                           │
│                                                                    │
│  ┌─────────────┐    ┌──────────────┐    ┌────────────────┐        │
│  │  PlayerUI   │    │ AudioEngine  │    │  MusicStore    │        │
│  │ (UI制御)    │───>│ (再生・解析) │    │ (IndexedDB)    │        │
│  └─────────────┘    └──────────────┘    └────────────────┘        │
│         │                  │                    │                  │
│         │           ┌──────┴──────┐             │                  │
│         │           │  <audio>要素│             │                  │
│         │           │  (直接再生) │             │                  │
│         │           └─────────────┘             │                  │
│         │                  │                    │                  │
│         │           ┌──────┴──────┐    ┌────────┴───────┐         │
│         │           │WasmProcessor│    │  MP3 データ    │         │
│         │           │(RMS/Peak)   │    │  (永続保存)    │         │
│         │           └─────────────┘    └────────────────┘         │
│         │                                                          │
│  ┌──────┴──────┐    ┌──────────────┐   ┌─────────────────────┐   │
│  │ Service     │    │ Media Session│   │ ScrobbleManager     │   │
│  │ Worker      │    │ API          │   │ ├ LastFmClient      │   │
│  │(オフライン) │    │(ロック画面)  │   │ └ ScrobbleQueue     │   │
│  └─────────────┘    └──────────────┘   │   (IndexedDB 別DB)  │   │
│                                         └─────────────────────┘   │
└───────────────────────────────────────────────────────────────────┘
```

### ファイル構成

```
PWAMp3Player/
├── index.html          # メインHTML（UI構造・コメント詳細）
├── style.css           # ダークテーマのスタイルシート（モーダル・バッジ含む）
├── app.js              # メインアプリケーションロジック
│                       #   - extractArtwork: ID3v2 APIC フレーム解析
│                       #   - parseID3Tags: ID3v2 全メタデータ解析
│                       #       (TIT2/TPE1/TALB/TPE2/TRCK/TYER/TDRC/TCON/UFID/APIC)
│                       #   - decodeID3TextFrame: テキストフレームデコード
│                       #       (ISO-8859-1 / UTF-16 BOM / UTF-16BE / UTF-8)
│                       #   - MusicStore: IndexedDB 管理
│                       #   - AudioEngine: 再生・解析エンジン
│                       #   - PlayerUI: UIコントローラー
├── wasm-audio.js       # WebAssemblyオーディオ処理モジュール
│                       #   - WasmAudioProcessor クラス
│                       #   - RMS/Peak/Gainの高速計算
│                       #   - DFTスペクトラム解析（JSハイブリッド）
├── lastfm.js           # Last.fm Scrobble 連携モジュール
│                       #   - md5: 署名用 MD5 実装（RFC 1321）
│                       #   - LastFmClient: API 呼び出し・認証・セッション管理
│                       #   - ScrobbleQueue: オフラインキュー（独立 IndexedDB）
│                       #   - ScrobbleManager: 再生イベントと連動した Scrobble 制御
├── audio-processor.js  # AudioWorkletプロセッサ（将来拡張用）
├── manifest.json       # PWAマニフェスト
├── sw.js               # Service Worker（Cache First戦略）
└── icons/
    ├── icon-192.png    # アプリアイコン（192×192px）
    └── icon-512.png    # アプリアイコン（512×512px）
```

### 使用技術

| 技術 | 用途 |
|---|---|
| **WebAssembly** | RMS・Peak レベルの高速ベクトル演算 |
| **IndexedDB** | MP3 ファイル・Scrobble キューの永続ストレージ（各独立 DB） |
| **Web Audio API** | デコード専用 AudioContext（PCM バッファ取得） |
| **HTMLAudioElement** | 実際の音声出力（iOS バックグラウンド再生対応） |
| **Media Session API** | ロック画面・通知センターのコントロール表示 |
| **Service Worker** | オフラインキャッシュ（Cache First 戦略） |
| **HTML5 Canvas** | スペクトラムビジュアライザー描画 |
| **HTML5 Drag and Drop** | プレイリスト並び替え（PC） |
| **Touch Events** | プレイリスト並び替え（iOS タッチ） |
| **Last.fm API v2.0** | Scrobble 送信・Now Playing 送信・認証 |
| **Web Crypto / 純JS MD5** | Last.fm API 署名（RFC 1321 準拠） |
| **localStorage** | Last.fm セッション情報の永続化 |
| **navigator.onLine / online / offline** | オンライン/オフライン状態検知 |

---

## 設計上の工夫

### iOS バックグラウンド再生

iOS Safari では `AudioContext` を音声経路に挟むとロック画面で音が止まる問題があります。  
本アプリでは以下の設計でこれを解決しています：

```
【問題のある設計】
AudioBufferSourceNode → AudioContext → スピーカー
                         ↑ ロック画面でサスペンドされる

【本アプリの設計】
<audio> 要素 → スピーカー   ← 直接再生（ロック画面でも継続）
     ↓
decodeAudioData (別途PCMデコード)
     ↓
PCMバッファ → WasmProcessor → ビジュアライザー・レベルメーター
```

音声の出力は `<audio>` 要素が担当し、解析用の PCM データは別途 `decodeAudioData()` でデコードします。`AudioContext` は解析専用のため音声経路に介在せず、バックグラウンド再生に影響しません。

### 進行度監視の二系統対応（rAF + timeupdate）

iOS のロック画面中は `requestAnimationFrame` が停止します。  
このためシークバー・スペクトラム・レベルメーター用の rAF ループは画面ロック中は動きませんが、Scrobble の閾値判定には `<audio>` 要素の `timeupdate` イベントを使うことで、ロック中でも再生位置の進行を検出できるようにしています。

- **フォアグラウンド**: rAF ループで滑らかな UI 更新（60fps）
- **バックグラウンド / ロック画面**: `timeupdate` イベント（〜250ms 間隔）で Scrobble 閾値判定

### WebAssembly のインライン生成

通常 WebAssembly は外部の `.wasm` ファイルを読み込みますが、  
本アプリでは JavaScript コードから直接バイナリを構築します：

```javascript
// WAT（WebAssemblyテキスト形式）でのRMS計算イメージ
// (func $process_rms (param $ptr i32) (param $len i32) (result f32)
//   ...ループでサンプルを読み込み、二乗和→sqrt...
// )

// → JSコードがこのバイナリを直接構築して WebAssembly.compile() に渡す
const binary = this._buildWasmBinary(); // Uint8Array
const module = await WebAssembly.compile(binary);
```

これにより外部ファイルなしで単一の JS ファイルに完結し、GitHub Pages への配信が容易になります。

### ID3v2 メタデータ抽出（アートワーク + テキストタグ）

MP3 ファイルには ID3v2 形式のメタデータが埋め込まれており、  
各種フレームにタイトル・アーティスト・アルバム・アートワーク等が含まれます：

```
MP3ファイル
└── ID3v2 ヘッダー (10バイト)
    ├── TIT2 / TT2  : タイトル
    ├── TPE1 / TP1  : アーティスト
    ├── TALB / TAL  : アルバム
    ├── TPE2 / TP2  : アルバムアーティスト
    ├── TRCK / TRK  : トラック番号
    ├── TYER / TDRC : 年
    ├── TCON / TCO  : ジャンル
    ├── UFID / UFI  : MusicBrainz 識別子（MBID）
    ├── APIC / PIC  : アルバムアート画像
    │   ├── エンコーディング (1B)
    │   ├── MIME タイプ (null終端)
    │   ├── 画像タイプ (1B)
    │   ├── 説明文 (null終端)
    │   └── 画像データ (JPEG/PNG)
    └── ...
```

本アプリは ID3v2.2 / v2.3 / v2.4 すべてに対応し、  
テキストフレームのエンコーディング（ISO-8859-1 / UTF-16 BOM / UTF-16BE / UTF-8）を自動判別してデコードします。MBID は Last.fm API で楽曲を一意に特定する際にも利用されます。

### Last.fm Scrobble 連携

Last.fm API v2.0（`https://ws.audioscrobbler.com/2.0/`）に対して認証・Now Playing・Scrobble 送信を行います：

```
【認証フロー】
ユーザーが入力した API Key / Secret / Username / Password
     ↓ auth.getMobileSession (MD5 署名付き)
session_key（localStorage に永続化）

【再生時のフロー】
曲開始
  ├─ track.updateNowPlaying 送信（オンライン時のみ・キュー対象外）
  └─ ScrobbleManager 内部状態初期化
再生進行（timeupdate）
  ├─ 閾値到達（曲長 30s 以上 かつ 50% 以上 or 4分以上 再生）
  ├─ オンライン → track.scrobble 送信
  └─ オフライン or 送信失敗 → IndexedDB キュー（pwa-mp3-player-lastfm）へ退避

【オンライン復帰時】
window 'online' イベント → flushQueue()
  └─ キュー内エントリを最大50件ずつバッチ送信（track.scrobble 配列形式）
```

Last.fm の署名は「パラメータをキー名のアルファベット順に並べ、`key1value1key2value2...` + `api_secret` の MD5」をリクエストに付与する方式で、本アプリでは純JS の MD5 実装（RFC 1321 準拠）を同梱しています。

認証情報（API Key / Secret / session_key / username）はすべて **ブラウザの localStorage にのみ保存** され、外部サーバーに送信されることはありません。ログアウト時は即座に削除されます。

---

## ブラウザ対応状況

| ブラウザ | 動作確認 | 備考 |
|---|---|---|
| iOS Safari 16+ | ✅ | ロック画面再生・PWA インストール対応 |
| Android Chrome | ✅ | PWA インストールバナー表示 |
| Chrome (PC) | ✅ | ドラッグ＆ドロップ対応 |
| Firefox | ✅ | AudioWorklet 対応 |
| Edge | ✅ | Chrome と同等 |
| iOS Chrome / Firefox | ⚠️ | PWA インストール不可（Safari 限定） |

---

## ローカル開発

静的ファイルなので任意の HTTP サーバーで起動できます。

```bash
# Python を使う場合
python -m http.server 8080

# Node.js (npx) を使う場合
npx serve .

# VS Code の Live Server 拡張機能でも可
```

ブラウザで `http://localhost:8080` を開いてください。

> **Note**: `file://` プロトコルでは Service Worker・IndexedDB が正常動作しないため、必ず HTTP サーバー経由でアクセスしてください。

---

## ライセンス

MIT License
