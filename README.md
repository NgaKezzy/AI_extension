# AI Study Helper

Extension Chrome Manifest V3 đọc câu hỏi đang hiển thị, gửi nội dung đến Gemini API (hoặc Groq API miễn phí) và hiện đáp án đề xuất ngắn gọn dạng `Câu 1: B` trong một bảng nổi. Extension không tự chọn và không nộp đáp án.

Sau khi nhận kết quả, extension tô nổi lựa chọn được AI đề xuất và gắn nhãn bên cạnh câu hỏi. Việc này chỉ thay đổi giao diện; radio vẫn do người dùng tự chọn.

Khi người dùng nhập xong API key, extension tự tải danh sách model mà key đó được phép dùng, ưu tiên model mạnh và mới nhất, rồi tự lưu lựa chọn. Khi chưa có key, danh sách model bị khóa để tránh hiển thị model không khả dụng.

Nếu model đang dùng trả lỗi quota, rate limit, quá tải tạm thời hoặc không còn khả dụng, extension tự thử tối đa 5 model Gemini phù hợp và chỉ lưu model khi gọi thành công. Model bị lỗi được tạm bỏ qua (30 ngày nếu ngừng hoạt động, 1 ngày nếu hết quota ngày, theo thời gian Google yêu cầu nếu bị giới hạn theo phút, 5 phút nếu quá tải hoặc quá 45 giây không phản hồi) để không gọi lại model hỏng.

Nếu có Groq API key, extension chuyển sang Groq khi Gemini lỗi, theo thứ tự `openai/gpt-oss-120b`, `llama-3.3-70b-versatile`, `openai/gpt-oss-20b`, `llama-3.1-8b-instant` và cũng tạm bỏ qua model Groq bị lỗi. Chỉ nhập Groq key (bỏ trống Gemini) để dùng riêng Groq.

Có thể khai báo nhiều Groq key trong file `config.js` (đã git-ignore): `self.DEFAULT_GROQ_API_KEYS = ["gsk_...", "gsk_..."];`. Khi một key hết lượt, extension tự chuyển sang key kế tiếp; mỗi cặp key + model được tạm nghỉ riêng theo thời gian Groq yêu cầu, key sai bị bỏ qua 1 ngày. Giới hạn miễn phí của Groq tính theo tài khoản, nên các key phải thuộc các tài khoản Groq khác nhau mới có thêm lượt.

## Cài đặt

1. Mở `chrome://extensions`.
2. Bật **Developer mode**.
3. Chọn **Load unpacked** và chọn thư mục dự án này.
4. Tạo API key tại [Google AI Studio](https://aistudio.google.com/app/apikey).
5. Mở **Details → Extension options**, nhập Gemini API key rồi lưu. Có thể nhập thêm Groq API key miễn phí (tạo tại [console.groq.com](https://console.groq.com/keys)) làm dự phòng.
6. Nhấn **Tải danh sách model**, chọn một model hỗ trợ `generateContent`, rồi lưu.
7. Mở trang bài học, bấm biểu tượng extension và chọn **Phân tích trang này**.

## Lưu ý bảo mật và chi phí

- API key nằm trong `chrome.storage.local` của profile Chrome. Không commit key vào mã nguồn và không chia sẻ profile trình duyệt.
- Các câu hỏi được gửi đến Google Gemini hoặc Groq để xử lý và có thể phát sinh phí API.
- Với bản phát hành cho nhiều người dùng, nên thay API key phía client bằng một backend riêng có xác thực và giới hạn lưu lượng.

## Cấu trúc

- `content.js`: đọc câu hỏi và hiển thị bảng kết quả.
- `background.js`: gọi Gemini `generateContent` API, dự phòng Groq chat completions.
- `options.*`: lưu API key và tên model.
- `popup.*`: nút bắt đầu phân tích.
# AI_extension
