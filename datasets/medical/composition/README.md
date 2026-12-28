# Tham chiếu purin thực phẩm USDA/ODS-NIH 2026

Nguồn là [USDA and ODS-NIH Database for the Purine Content of Foods, Release 3.0](https://www.ars.usda.gov/northeast-area/beltsville-md-bhnrc/beltsville-human-nutrition-research-center/methods-and-application-of-food-composition-laboratory/mafcl-site-pages/purine-content-of-foods/), công bố tháng 9/2026. Repo giữ [workbook gốc](PURINEDATABASEANDDATASOURCES2026.xlsx), [tài liệu nguồn](https://www.ars.usda.gov/ARSUserFiles/80400535/Data/Purine/PURINEDATABASEDOCUMENTATION2026.pdf), [manifest và SHA-256](purine_manifest.json), [516 bản ghi chuẩn hóa](usda_purine_2026.jsonl) cùng [14 mã nghiên cứu](usda_purine_studies_2026.json). Bản chuẩn hóa có 501 dòng thực phẩm và 15 dòng đồ uống có cồn. Hai dòng thực phẩm ghi `ND` ở tổng purin được giữ là *không phát hiện*, không chuyển thành số 0.

Mỗi dòng giữ vị trí bảng tính, tên thực phẩm gốc, số mẫu, nguồn nghiên cứu, xuất xứ, cơ sở `mg/100g` hoặc `mg/100mL`, bốn base purin, tổng bốn base và uric acid riêng. Với mỗi base, tệp còn giữ sai số chuẩn của trung bình (`standard_error_of_mean`), trị nhỏ nhất và lớn nhất khi nguồn báo. `not_reported`, `not_detected`, `trace` và `unparsed_footnote` là trạng thái riêng. Dòng `T1-R156` giữ sai khác 0,1 mg/100 g giữa tổng của nguồn và phép cộng bốn số base hiển thị. Không sửa tổng của nguồn theo phép cộng số đã làm tròn.

Bảng này **không phải bảng purin của các SKU Việt Nam**. Chỉ đối chiếu định lượng khi mẫu khớp thực phẩm, bộ phận, trạng thái chế biến và cơ sở khối lượng/thể tích. Tên nguyên liệu trên nhãn hoặc món có thành phần hỗn hợp chưa đủ để lấy một số purin từ bảng. Không lấy urat máu làm lượng purin trong thực phẩm. Tài liệu nguồn nêu rõ biến thiên giữa loại, phương pháp chế biến, công thức sản phẩm và lô. Khi chưa xác minh được mẫu phù hợp, kết quả định lượng của app là **Chưa đủ dữ liệu**.

Để tái tạo tệp chuẩn hóa từ workbook đã ghim, cài `openpyxl` và chạy từ gốc repo:

```bash
python datasets/scripts/import_usda_purine.py
python datasets/scripts/validate_medical.py
```

Script kiểm SHA-256 của workbook, cấu trúc bảy sheet, nguồn của từng dòng và số lượng bản ghi. [Tài liệu nguồn](https://www.ars.usda.gov/ARSUserFiles/80400535/Data/Purine/PURINEDATABASEDOCUMENTATION2026.pdf) mô tả phương pháp và giới hạn của dữ liệu. Phần thực phẩm bổ sung có trong workbook gốc nhưng chưa đưa vào tệp chuẩn hóa vì SRS hiện đánh giá thực phẩm đóng gói.
