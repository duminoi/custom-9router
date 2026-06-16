# 🩹 Kiro IDE + BYOK Vision Fix (fork of decolua/9router)

> Branch: `fix/kiro-vision-forward`
> Upstream gốc: https://github.com/decolua/9router
> Vấn đề tham chiếu: https://github.com/decolua/9router/issues/425

---

## 1. Vấn đề ban đầu

Khi dùng 9router làm **MITM proxy** để route request từ Kiro IDE sang **BYOK model** (Claude Sonnet 4.5, GPT-4o, Gemini, v.v…), upload ảnh vào khung chat của Kiro IDE sẽ **mất hoàn toàn**:

| Cách dùng | Text | Ảnh |
|---|---|---|
| Kiro IDE thuần (CodeWhisperer gốc) | ✅ | ✅ |
| Kiro IDE + BYOK model qua **9router upstream** | ✅ | ❌ **bị bỏ** |
| Kiro IDE + BYOK model qua **fork này** | ✅ | ✅ |

Model "không thấy" ảnh, agent chỉ nhận phần text và thường trả lời kiểu *"tôi không nhận được hình ảnh nào"* hoặc trả lời sai lệch.

## 2. Nguyên nhân kỹ thuật

Kiro IDE gửi request tới AWS CodeWhisperer theo format:

```json
{
  "conversationState": {
    "currentMessage": {
      "userInputMessage": {
        "content": "Mô tả ảnh này",
        "modelId": "...",
        "origin": "AI_EDITOR",
        "images": [
          { "format": "jpeg", "source": { "bytes": "<base64>" } }
        ]
      }
    }
  }
}
```

Điểm mấu chốt: **CodeWhisperer đặt ảnh trực tiếp trên `userInputMessage.images`** (KHÔNG nằm trong `userInputMessageContext.images`).

Trong `src/mitm/handlers/kiro.js` của upstream, hàm `convertUserInputMessage` chỉ đọc:

- `uim.content` (text)
- `uim.userInputMessageContext?.toolResults` (kết quả tool)

→ **`uim.images` bị bỏ rơi hoàn toàn** khi MITM convert sang OpenAI chat completion để gọi BYOK model.

Phía downstream, 9router đã có sẵn translator OpenAI ↔ Anthropic và OpenAI ↔ Gemini (xử lý `image_url` content block) trong `open-sse/translator/` và `open-sse/services/provider.js`. Chỉ cần MITM chuyển đúng format ảnh là toàn bộ pipeline hoạt động.

## 3. Những gì đã thay đổi

File: `src/mitm/handlers/kiro.js` (so với upstream `master`).

### 3.1. Hàm mới `convertKiroImageToOpenAI(img)`

- Đọc ảnh từ `source.bytes` (và fallback `source.data`, `img.bytes`, `img.data`).
- Hỗ trợ cả **base64 thuần** lẫn **data URL** (`data:image/jpeg;base64,...`).
- Tự resolve MIME subtype từ:
  1. Trường `format` (ưu tiên cao nhất)
  2. Data URL prefix nếu có
  3. Mặc định `jpeg` (chuẩn CodeWhisperer)
- Chuẩn hoá `jpg` → `jpeg`.
- Trả về block OpenAI chuẩn:

```js
{ type: "image_url",
  image_url: { url: "data:image/<fmt>;base64,<data>" } }
```

### 3.2. Sửa `convertUserInputMessage(uim)`

- Đọc `uim.images` (nếu có) qua `convertKiroImageToOpenAI`.
- Khi có ảnh → đổi user message sang dạng `content[]` (text + image_url) để BYOK model thấy ảnh.
- Nếu không có ảnh → giữ nguyên text-only shortcut để body request nhỏ.
- Vẫn hỗ trợ `toolResults` song song với ảnh (tool messages emit trước, user message với ảnh emit sau).

## 4. Cách đồng bộ với upstream

Repo này có 2 remote:

```bash
git remote -v
# origin    https://github.com/duminoi/custom-9router.git  (fork của bạn)
# upstream  https://github.com/decolua/9router.git          (gốc tác giả)
```

Lấy update mới nhất từ upstream:

```bash
# Lấy commit mới từ upstream
git fetch upstream

# Merge/rebase từ upstream vào master
git checkout master
git merge upstream/master        # hoặc: git rebase upstream/master

# Cherry-pick hoặc rebase fix vào master
git checkout fix/kiro-vision-forward
git rebase master

# Đẩy lên fork của bạn
git push origin fix/kiro-vision-forward
git push origin master
```

Khi upstream merge fix chính thức cho issue #425, bạn chỉ cần fetch + rebase như trên, fix của bạn sẽ tự động gộp/xoá tuỳ conflict.

## 5. Cách chạy

```bash
# Cài deps lần đầu
cp .env.example .env
npm install

# Chạy dev (đã có sửa)
npm run dev

# Hoặc chạy production
npm run build
PORT=20128 HOSTNAME=0.0.0.0 NEXT_PUBLIC_BASE_URL=http://localhost:20128 npm run start
```

Dashboard mặc định: `http://localhost:20128`

## 6. Cách kiểm tra fix

1. Mở Kiro IDE, đổi endpoint sang 9router (BYOK model có vision, ví dụ `claude-sonnet-4.5` hoặc `gpt-4o`).
2. Trong chat, kéo thả 1 file ảnh (PNG/JPG) vào khung chat kèm text: *"Mô tả nội dung ảnh này"*.
3. Nếu agent phản hồi đúng nội dung ảnh → fix thành công.
4. Bật debug log (đã có sẵn `dbg()` trong handler) bằng cách chạy với `IS_DEV=true` để xem log ở `data/logs/mitm/kiro-debug.log`.

## 7. Tại sao không sửa sâu hơn (translator, etc.)

- 9router downstream đã có sẵn logic xử lý `image_url` content block ở `open-sse/translator/index.js`, `open-sse/services/provider.js`, `open-sse/translator/concerns/modality.js`. Nó tự động convert sang Anthropic `image` block khi BYOK là Claude, hoặc giữ nguyên `image_url` khi là OpenAI.
- Sửa chỉ 1 file (`src/mitm/handlers/kiro.js`) giữ patch tối thiểu → dễ cherry-pick, dễ rebase, ít xung đột với upstream.
- Không đụng vào các handler khác (antigravity, copilot, cursor) — chỉ Kiro mới gặp vấn đề này vì format ảnh của CodeWhisperer đặt trực tiếp trên `userInputMessage`.

## 8. Cấu trúc branch

| Branch | Mục đích |
|---|---|
| `master` | Mirror upstream `decolua/9router@master` (cập nhật thường xuyên) |
| `fix/kiro-vision-forward` | Chứa patch sửa vision, sẵn sàng merge vào `master` khi cần |

## 9. License

Giữ nguyên license gốc của decolua/9router (xem file `LICENSE`). Repo này chỉ là fork cá nhân với patch bổ sung.
