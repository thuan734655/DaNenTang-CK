# Kho GI nghiên cứu — Henry và cộng sự, 2021

Cập nhật 07/12/2026. Nguồn: C. J. Henry, R. Y. C. Quek, B. Kaur, S. Shyam, H. K. G. Singh, *A glycaemic index compendium of non-western foods*, Nutrition & Diabetes 11, 2 (2021), [DOI 10.1038/s41387-020-00145-w](https://doi.org/10.1038/s41387-020-00145-w). Giấy phép [CC BY 4.0](https://creativecommons.org/licenses/by/4.0/) được ghi trong bản XML của bài báo. Bản chuyển đổi trong repo do NutriGuard AI thực hiện, giữ nguyên nội dung các ô và thêm trạng thái kiểm tra; không hàm ý tác giả bảo chứng ứng dụng.

| Tệp | Nội dung |
| --- | --- |
| `PMC7791047.xml` | Bản XML đầy đủ tải từ [Europe PMC](https://www.ebi.ac.uk/europepmc/webservices/rest/PMC7791047/fullTextXML), giữ giấy phép và bảng nguồn. SHA-256: `37ba206f7570db0ffc9509d7b3f70f8b50cacaea8efc8d257fa02ee8cc170ec1`. |
| `gi_compendium_2021.jsonl` | 940 dòng của bảng Tab1, giữ mã dòng gốc, tên, quốc gia như báo cáo, GI, bất định, khẩu phần thí nghiệm, carbohydrate thí nghiệm, người tham gia và thực phẩm đối chứng. |
| `study_references.json` | Danh mục tài liệu tham khảo gốc; liên kết từ mã nghiên cứu của từng dòng. |

## Kết quả rà soát hiện tại

Bản nguồn ban đầu có 765 ứng viên và 175 dòng cần kiểm. Sau rà soát, **66/175 dòng trở thành ứng viên, 18/175 được xác nhận thang khác, 91/175 còn chờ nghiên cứu gốc**. Bốn dòng ngoài hàng đợi cũng được hiệu chỉnh. Lớp dữ liệu sau rà soát có **831 ứng viên, 18 dòng thang khác và 91 dòng chưa xác minh đủ**. Các trạng thái này không chứng nhận đạt ISO, khớp SKU hoặc được duyệt lâm sàng.

Đọc [báo cáo rà soát và điểm còn vướng](REVIEW_REPORT.md), `review_decisions.json` và `review_ledger.jsonl`. Tích hợp bằng **gi_reviewed_2021.jsonl**; giữ `gi_compendium_2021.jsonl` làm bản nguồn đối chiếu. Mọi trường `*_raw` vẫn giữ nguyên theo compendium. Một số dòng có trường xác minh riêng và `original_values`; không lấy lại ô raw đã phát hiện sai để tính toán.

Đã đối chiếu và sửa các trường hợp như dòng 378 nhầm loại mì/GI, dòng 561–563 nhầm món và carbohydrate thí nghiệm, dòng 923 có dấu ngoặc thừa. Dòng 14–15 được bổ sung trung bình chung do tác giả báo, kèm SD. Hai dòng GIR 375/377 được giữ ở thang cơm và bị chặn khỏi GL glucose. Các giá trị GIG tác giả quy đổi không được nhân hệ số lần nữa.

## Điều kiện dùng cho GL

Trước khi tính GL, cần đối chiếu thực phẩm, thương hiệu/công thức nếu có, cách chế biến, thang glucose, quần thể, phương pháp và bất định của phép đo. Phải có **carbohydrate khả dụng của khẩu phần dự định dùng**. Carbohydrate và khối lượng ở bảng là của phần ăn thí nghiệm, không tự dùng làm khẩu phần hiện tại của người dùng. Các dòng có thang bánh mì/cơm không tự đổi bằng hệ số chung chỉ vì tiêu đề bảng ghi glucose = 100.

Không ghép GI bằng tên gần giống hoặc trung bình của nhóm món. Không có dòng nào trong kho được tự động gắn vào bảy SKU Việt Nam hiện có. Kết quả GL chỉ được bật sau khi bằng chứng khớp đã được xác minh. GI/GL không dự báo chính xác đường huyết hoặc liều insulin của một cá nhân.

## Nguồn đã kiểm nhưng chưa nhập

| Nguồn | Kết quả kiểm tra ngày 07/12/2026 |
| --- | --- |
| [International tables 2021](https://doi.org/10.1093/ajcn/nqab233) | Nguồn quan trọng, nhưng truy cập công khai không tự xác nhận quyền tái phân phối toàn bộ bảng. Chưa chép hàng loạt vào repo. |
| [Kho NHANES GI/GL của tác giả nghiên cứu 2024](https://github.com/dellacortelab/nhanes_gigl) | MIT áp dụng cho mã. CSDL đầy đủ yêu cầu đề xuất nghiên cứu, thỏa thuận sử dụng và chấp thuận của tác giả; chưa nhập dữ liệu chưa được cấp. |
| [Nghiên cứu GI thực phẩm Việt Nam năm 2001](https://doi.org/10.1038/sj.ejcn.1601265) | Có thực phẩm gần bối cảnh Việt Nam; chưa xác nhận quyền tái phân phối bảng đầy đủ, chưa nhập nguyên bảng. |

Tái tạo bằng `python datasets/scripts/import_gi_compendium.py`, sau đó `python datasets/scripts/review_gi_compendium.py` và `python datasets/scripts/validate_medical.py`. Importer chỉ dùng thư viện chuẩn Python. SHA ghim bản tải hiện tại; nếu nguồn thay đổi, phải kiểm tra diff trước khi thay SHA.
