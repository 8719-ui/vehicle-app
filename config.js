// 車両管理アプリ 設定ファイル
// セットアップ時に管理者が書き換えるのはこのファイルだけです。
// ここに書くのは「公開されてもよい識別子」だけです。
// パスワード・秘密鍵・スプレッドシートのURLは絶対に書かないでください。
window.VEHICLE_APP_CONFIG = {
  // Google Cloud で発行した OAuth クライアントID（例: 1234567890-xxxx.apps.googleusercontent.com）
  GOOGLE_CLIENT_ID: "370952708986-luauoihc1t9ckl08mo4p7n12c7r7godv.apps.googleusercontent.com",
  // Apps Script WebアプリのURL（デプロイ後に表示される https://script.google.com/macros/s/.../exec）
  API_URL: "https://script.google.com/macros/s/AKfycbxfHt0_YSMENGNJBq3VrUu4jc61hQarCSxX27Oryij4sETDBy9XzlO4L3lwRBbmpOCG/exec",
  APP_NAME: "車両管理"
};
