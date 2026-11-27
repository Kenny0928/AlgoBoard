# AlgoBoard

給程式設計老師用的螢幕白板。上課時按一個快速鍵，就能把螢幕畫面「凍結」，直接在上面畫陣列、指標、樹、箭頭，把演算法一步一步畫給學生看。

- **輕量**：安裝檔只有幾 MB，用系統內建的瀏覽器引擎，不另外裝一套 Chromium；待命時幾乎不吃 CPU。
- **Windows、macOS 都能用**。
- **投影、Google Meet 都看得到**：標註直接畫在螢幕上，所以大屏和線上學生看到的是同一個畫面。

## 怎麼用

| 快速鍵（Windows / Mac） | 功能 |
| --- | --- |
| `Ctrl+Shift+1` / `⌘⇧1` | **擷取當下畫面**：凍結螢幕，直接在上面畫。再按一次就關閉 |
| `Ctrl+Shift+2` / `⌘⇧2` | **開始步驟紀錄**：每一步存成一頁，最後可以一頁一頁播放或匯出 |
| `Ctrl+Shift+0` / `⌘⇧0` | **空白白板**：方格紙、白板、黑板 |

AlgoBoard 啟動後會待在系統匣（Windows 右下角）或選單列（Mac 右上角），隨時按快速鍵就能用。主視窗可以設定「開機時自動啟動」。

### 畫圖工具

| 按鍵 | 工具 | 說明 |
| --- | --- | --- |
| V | 選取 | 拖曳移動；按兩下可以修改文字；方向鍵微調位置；Delete 刪除 |
| P | 畫筆 | |
| H | 螢光筆 | 半透明，適合畫重點 |
| L / A | 直線 / 箭頭 | 按住 Shift 會鎖定 45° |
| R / O | 矩形 / 橢圓 | 按住 Shift 會畫成正方形或正圓 |
| T | 文字 | Enter 確定，Shift+Enter 換行 |
| G | **陣列** | 輸入 `3 7 1 9`，自動畫成格子並標上索引；空格子輸入 `_` |
| I | **指標** | 輸入 `i`、`left`、`mid`，畫出可以拖曳的指標箭頭 |
| N | **節點** | 畫樹、圖的圓形節點，再用直線或箭頭連起來 |
| K | 雷射筆 | 線條一秒後會自己消失，適合指東西 |
| E | 橡皮擦 | 碰到哪個物件就刪掉哪個 |

| 按鍵 | 動作 |
| --- | --- |
| 1–8 | 換顏色（有選取物件時，會一起改那個物件的顏色） |
| `[` `]` | 線條變細 / 變粗 |
| B | 切換背景：截圖 → 白板 → 方格紙 → 黑板 |
| Tab | 隱藏或顯示工具列（點一下工具列標題可以收合） |
| Ctrl/⌘ + Z、Ctrl/⌘ + Shift + Z | 復原、重做 |
| Ctrl/⌘ + S | 儲存專案（`.algoboard`，下次打開還能繼續改） |
| Ctrl/⌘ + E | 匯出 PNG（步驟紀錄可以一次匯出全部步驟） |
| Ctrl/⌘ + O | 開啟專案 |
| Esc | 關閉畫板 |

### 步驟紀錄

1. 按 `Ctrl+Shift+2`，目前畫面會變成第 1 步。
2. 畫完一步後：
   - 按 **Enter** 或「下一步（沿用畫面）」：把現在的畫面和筆跡複製成下一步，接著畫。適合「陣列交換一次、再畫下一次」。
   - 按 **Esc** 回到電腦，例如讓程式跑到下一行，再按 `Ctrl+Shift+1`：重新擷取螢幕當成下一步。紀錄進行中按 Esc 只會暫時收起畫板，不會結束紀錄。
3. 用 ← → 在步驟之間切換。
4. 按「結束紀錄」，選擇存成專案或匯出 PNG。

AlgoBoard 不會自動存檔。關閉時如果還沒存，會問你要存成專案、匯出 PNG，還是不存。

### 搭配 Google Meet

分享畫面時請選 **「整個螢幕」**。如果只分享某個視窗或分頁，線上的學生看不到標註。

## 安裝

到 [Releases](../../releases) 下載最新版：

- **Windows**：`AlgoBoard_x.x.x_x64-setup.exe`
- **Mac（Apple 晶片 M1 以後）**：`AlgoBoard_x.x.x_aarch64.dmg`
- **Mac（Intel）**：`AlgoBoard_x.x.x_x64.dmg`

這個 App 沒有向 Apple、Microsoft 購買程式碼簽章，所以第一次開啟時系統會跳出警告：

- **Windows**：出現「Windows 已保護您的電腦」時，按「其他資訊」→「仍要執行」。
- **Mac**：把 App 拖進「應用程式」後打開。如果出現「無法驗證開發者」，到「系統設定 → 隱私權與安全性」，在最下面按「強制打開」。如果顯示「已損毀」，打開「終端機」執行：

  ```bash
  xattr -cr /Applications/AlgoBoard.app
  ```

- **Mac 螢幕錄製權限**：第一次擷取畫面時，按「開啟系統設定」，在「螢幕與系統錄音」打開 AlgoBoard。回來再按一次快速鍵，選「重新啟動 AlgoBoard」就能用了。之後更新版本也不用重新授權。

## 開發

需要 [Node.js](https://nodejs.org/) 18 以上和 [Rust](https://rustup.rs/)。Windows 還需要「Visual Studio C++ Build Tools」。

```bash
npm install
npm run dev      # 開發模式
npm run build    # 打包成安裝檔（輸出在 src-tauri/target/release/bundle/）
```

### macOS 簽章（避免每次更新都要重新授權螢幕錄製）

macOS 用 App 的簽章來記住權限。臨時簽章每次打包都不一樣，所以這個專案改用一張固定的自簽憑證：

```bash
scripts/signing.sh init      # 第一次：產生憑證，存在 ~/.algoboard-signing/（請備份）
scripts/signing.sh build     # 用憑證簽章並打包（Mac 上取代 npm run build）
scripts/signing.sh secrets   # 列出要放進 GitHub Secrets 的值，讓 CI 用同一張憑證
```

GitHub Actions 會讀取 `MACOS_CERT_P12` 和 `MACOS_CERT_PASSWORD` 這兩個 Secrets。沒有設定的話會改用臨時簽章，這時使用者每次更新都要重新授權。

### 專案結構

```
src/                 前端（純 HTML/CSS/JS，沒有框架、不需要打包工具）
  board.html/js/css  全螢幕畫板：工具、步驟紀錄、存檔匯出
  home.html          主視窗
src-tauri/
  src/main.rs        快速鍵、螢幕擷取、系統匣、視窗層級、檔案讀寫
  tauri.conf.json    App 設定
scripts/make-icons.mjs  產生圖示（npm run icons）
```

### 效能設計

- 畫布分成三層：截圖層、已完成筆跡層、即時層。畫圖時只重畫即時層；沒有操作時不跑任何迴圈。
- 截圖在 Rust 端用快速壓縮編成 PNG，以二進位資料直接傳給畫板，不經過 base64 轉換。
- 主視窗需要時才建立，關掉就釋放。畫板關閉時會釋放截圖和畫布占用的記憶體。

### 發布新版本

1. 修改 `package.json`、`src-tauri/tauri.conf.json`、`src-tauri/Cargo.toml` 裡的 `version`。
2. 推一個 tag：

   ```bash
   git tag v0.1.0
   git push origin v0.1.0
   ```

3. GitHub Actions 會自動打包 Windows 和 Mac，建立一個草稿 Release。確認沒問題後，到 GitHub 按 **Publish release**。

## 授權

MIT
