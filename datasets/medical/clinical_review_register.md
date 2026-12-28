# Sổ rà soát để phát hành quy tắc y tế — năm nhóm SRS

Cập nhật **07/12/2026**. Phạm vi là dị ứng thực phẩm, đái tháo đường, tăng huyết áp, gout và bệnh thận mạn theo `condition_profiles.json` 1.5. Bộ nguồn, dữ kiện, từ điển dị nguyên, dữ liệu purin/GI và ma trận bối cảnh là **dữ liệu phát triển có dẫn chứng**. Tệp này ghi rõ điểm cần người có chuyên môn y tế duyệt trước khi cho ứng dụng đưa ra cảnh báo cá nhân. Nó không tạo ngưỡng, hồ sơ, ca bệnh hoặc sản phẩm giả.

## Mức sẵn sàng chung

| Thành phần | Hiện trạng | Điều kiện để dùng trong ứng dụng |
| --- | --- | --- |
| Giải thích và truy xuất nguồn | 58 nguồn, 102 dữ kiện, 102 đoạn RAG tiếng Việt; mỗi nội dung có nguồn và phạm vi | Kiểm chất lượng truy xuất PostgreSQL FTS với 69 ca; rà soát bản giải thích tiếng Việt và lịch cập nhật nguồn. |
| Định danh chất và đơn vị | 17 đại lượng, 8 cặp dễ nhầm được mô tả trong `measurement_semantics.json` | Áp bộ kiểm tra vào parser nhãn, rule engine và đầu vào mục tiêu cá nhân. |
| Dị nguyên | Danh mục FDA, Codex/EU và các tên riêng; phân biệt có chứa/có thể chứa/không rõ | Đối chiếu từ điển với nhãn Việt Nam, chính sách nguy cơ nhiễm chéo và trường hợp nhãn mờ; duyệt hành vi Đỏ và Chưa đủ dữ liệu. |
| Chất dinh dưỡng theo khẩu phần | Các căn cứ về carbohydrate, natri, đạm, kali, phospho và quy đổi có nguồn | Cần số liệu của đúng SKU hoặc mẫu thực phẩm phù hợp, cơ sở 100 g/100 mL/khẩu phần và lượng dùng thực. |
| Purin định lượng | 501 thực phẩm và 15 đồ uống từ USDA/ODS-NIH, giữ nguồn, xuất xứ, số mẫu và cách trình bày gốc | Chỉ dùng khi xác minh được thực phẩm, phần, chế biến và cơ sở đo khớp; không tự gán cho SKU Việt Nam. |
| GI nghiên cứu | 940 dòng của Henry và cộng sự 2021, CC BY 4.0; 831 ứng viên cần khớp thực phẩm, 18 dòng thang khác, 91 dòng cần kiểm nguồn | Cả hai nhóm cần rà soát phương pháp và đối chiếu đúng thực phẩm, quần thể, chế biến, thang glucose; cần carbohydrate khả dụng của khẩu phần hiện tại. |
| Ngưỡng cảnh báo cá nhân | Chưa có bộ ngưỡng được chuyên môn phê duyệt; nguồn hiện là mốc tham chiếu theo từng dân số/bối cảnh | Chuyên môn phải duyệt chất, đơn vị, toán tử, cơ sở khẩu phần/ngày/kg, đối tượng, chống chỉ định và cách xử lý thiếu dữ liệu cho từng quy tắc. |

## Danh mục duyệt theo 16 bước đánh giá

`ready` của ma trận chỉ nghĩa là các **loại đầu vào** đã có. Nó không chứng nhận phép đo, phép đối chiếu hay quyết định lâm sàng đã được duyệt.

| Nhóm / bước trong `condition_profiles.json` | Bằng chứng đã có | Việc phải duyệt trước khi bật kết luận cá nhân |
| --- | --- | --- |
| Dị ứng / `allergen_label_match` | Nguồn FDA, Codex, NICE; từ điển thành phần và “có thể chứa”; quy tắc theo FR-16, không dựa lượng khẩu phần. | Chuẩn hóa dị nguyên cá nhân, phân biệt hiện diện đã xác minh với tên hương vị/mô tả không rõ; rà soát xử lý nhiễm chéo và nhãn cũ. Không lấy mốc khai báo sulfite làm liều an toàn. |
| Đái tháo đường / `carbohydrate_portion` | Nguồn ADA, NIDDK, BYT; căn cứ lượng carbohydrate theo khẩu phần. | Xác minh số trên nhãn, cơ sở tính và lượng dùng; cách hiển thị riêng cho típ 1, típ 2, trẻ em, thai kỳ và CKD. |
| Đái tháo đường / `glycemic_load` | Công thức GL và kho GI Henry 2021 có nguồn, giấy phép và cột ngữ cảnh. | Có GI đáng tin của **đúng thực phẩm, cách chế biến và thang tham chiếu** cùng carbohydrate khả dụng của đúng khẩu phần. Không suy GI từ tên nhóm, không dùng carbohydrate tổng mặc định. Các dòng được đánh dấu cần kiểm nguồn chưa dùng để tính GL. |
| Đái tháo đường / `carbohydrate_personal` | Ma trận phân biệt khẩu phần với tổng ngày; mốc thai kỳ chỉ ở phạm vi tổng ngày. | Duyệt mục tiêu cá nhân theo kế hoạch điều trị, đơn vị, cơ sở và toán tử; chứng minh khẩu phần dự định chưa cộng vào tổng ngày. |
| Tăng huyết áp / `sodium_portion` | Mốc và phép quy đổi natri/muối từ WHO, AHA/ACC, BYT. | Xác minh chất ghi trên nhãn là natri hay muối, quy đổi theo khẩu phần và chính sách hiển thị cho trẻ em, thai kỳ, CKD. |
| Tăng huyết áp / `sodium_personal_serving` | Cấu trúc mục tiêu theo khẩu phần. | Chỉ dùng mục tiêu khẩu phần đã được xác nhận cho người đó; không tự lấy mốc dân số theo ngày để so một khẩu phần. |
| Tăng huyết áp / `sodium_personal_day` | Mốc dân số có phạm vi; logic yêu cầu tổng ngày và phần dự định. | Duyệt mục tiêu ngày, tổng đã dùng, cách tính khi thiếu bữa khác và xung đột với kế hoạch CKD/thai kỳ. |
| Gout / `gout_ingredient_context` | Hướng dẫn BYT/NICE; phân biệt gout với tăng urat máu đơn lẻ. | Duyệt tập thành phần có thể giải thích định tính và ngôn ngữ kết luận; tên món hoặc xét nghiệm urat không chứng minh lượng purin của món. |
| Gout / `purine_portion` | Kho USDA/ODS-NIH 516 dòng, bốn base purin, tổng, số mẫu và nguồn từng dòng. | Duyệt tiêu chí ghép mẫu với thực phẩm/SKU, phần ăn, cách nấu và độ bất định; hai dòng `ND` không phải 0. Không dùng số purin thay chỉ số urat máu. |
| Gout / `purine_personal` | Ma trận cơ sở so sánh theo kế hoạch cá nhân. | Cần mục tiêu purin được chuyên môn xác nhận cho đúng người, cơ sở thời gian và bối cảnh; hiện **không** có ngưỡng purin cá nhân được duyệt trong kho. |
| CKD / `ckd_nutrient_portion` | Nguồn BYT/KDIGO cho natri, đạm, kali, phospho và bối cảnh điều trị. | Xác minh chỉ số từng chất của sản phẩm; nhãn có tên phụ gia phosphat không cung cấp mg phospho. Không dùng kali/phosphat máu làm hàm lượng thực phẩm. |
| CKD / `ckd_sodium_personal` | Ma trận CKD và đồng mắc tăng huyết áp. | Duyệt mục tiêu natri cho đúng giai đoạn, điều trị và người bệnh; xử lý xung đột giữa các kế hoạch. |
| CKD / `ckd_protein_personal` | Nguồn phân biệt CKD chưa lọc và đang lọc; cơ sở g/kg/ngày. | Xác minh cân nặng dùng làm cơ sở, tình trạng lọc máu, tổng đạm ngày và quyết định của chuyên môn; không áp cùng một số cho mọi CKD. |
| CKD / `ckd_potassium_personal` | Nguồn nêu vai trò kali máu, tiền sử và kế hoạch điều trị. | Chỉ có mục tiêu khi bác sĩ/chuyên gia dinh dưỡng xác nhận; cần số kali thực phẩm và bối cảnh thuốc/xét nghiệm khi liên quan. |
| CKD / `ckd_phosphorus_personal` | Nguồn nêu bối cảnh phosphat máu và phụ gia phosphat. | Chỉ có mục tiêu khi được xác nhận; cần hàm lượng phospho định lượng, không tự đổi tên phụ gia thành mg. |
| CKD / `ckd_phosphate_presence` | Bằng chứng về phụ gia phosphat trong thành phần. | Duyệt từ điển phụ gia và mức kết luận định tính; không suy ra nồng độ hoặc mức vượt ngưỡng từ sự hiện diện. |

## Tiêu chí phát hành cho từng quy tắc

Một quy tắc chỉ được bật khi có: (1) nguồn và phiên bản áp dụng; (2) đối tượng và bối cảnh; (3) chất/đại lượng, đơn vị, cơ sở và toán tử; (4) nguồn số của đúng thực phẩm/nhãn; (5) mục tiêu cá nhân hợp lệ nếu cần; (6) ca ở dưới ngưỡng, đúng ngưỡng, trên ngưỡng, thiếu số, mâu thuẫn nguồn và bệnh đồng mắc; (7) người duyệt chuyên môn và ngày duyệt. Khi thiếu một điều kiện, trả **Chưa đủ dữ liệu** cho yếu tố đó, vẫn giữ các cảnh báo khác đã có chứng cứ.

Các ca hiện tại trong `condition_cases.json` kiểm **hợp đồng dữ liệu**; chúng chưa phải thẩm định lâm sàng. `retrieval_cases.json` là đáp án truy xuất mong đợi; chưa chứng minh worker FTS đạt được. Không công bố “hoàn thiện lâm sàng” chỉ từ số lượng nguồn hoặc số dòng thành phần. Tình trạng phát hành hiện tại vẫn là `source_checked_integration_data_pending_clinical_rule_approval`.

## Kết quả tìm tiếp về ngưỡng ngày 07/12/2026

| Nhóm | Căn cứ đang giữ trong `facts.json` | Kết luận để nhóm triển khai |
| --- | --- | --- |
| Dị ứng | `allergy.no-dose-fda`, nguồn `FAOWHO-ALLERGY-RFD` và các căn cứ khai báo sulfite | RfD của FAO/WHO phục vụ quản lý rủi ro ở dân số; FDA chưa đặt ngưỡng dị nguyên áp dụng như ngưỡng dung nạp cá nhân. Không giảm Đỏ của FR-16 chỉ vì khẩu phần dưới một RfD. Không dùng nồng độ sulfite khai báo nhãn làm mức an toàn cá nhân. |
| Đái tháo đường | `diabetes.ada-easd.individual-macros`, `diabetes.ada.meal-carbohydrate`, `diabetes.pregnancy.carbs-minimum` | Đồng thuận ADA/EASD 2026 tiếp tục yêu cầu cá thể hóa tỷ lệ chất đa lượng ở người lớn típ 2. Chưa có căn cứ để tạo một mức carbohydrate tối đa cho mọi sản phẩm và mọi người. Mốc tối thiểu thai kỳ không dùng làm ngưỡng tối đa. |
| Tăng huyết áp | `sodium.who.adults`, `hypertension.aha.sodium-upper`, `hypertension.aha.sodium-ideal`, nguồn `WHO-LSSS-2025` | Mốc natri khác nhau theo hướng dẫn và đối tượng, đều cần giữ phạm vi tổng ngày. Hướng dẫn muối thay thế của WHO không áp dụng cho người suy giảm bài tiết kali, trẻ em, thai kỳ hay để suy kết luận chung cho muối trong thực phẩm chế biến. |
| Gout | `gout.nice.diet-evidence`, `gout.nice.serum-vs-intake`, bộ purin USDA | NICE vẫn nêu thiếu bằng chứng cho một chế độ ăn cụ thể ngăn cơn gout/giảm urat. Kho số đo purin không tạo ra ngưỡng cá nhân; cần kế hoạch điều trị đã xác nhận nếu so sánh. |
| CKD | `ckd.sodium`, `ckd.protein-g3-g5`, `ckd.kdigo.diabetes-dialysis`, `ckd.kdigo.potassium-history`, `ckd.kdigo.phosphate-context` | Tiếp tục giữ riêng natri, đạm, kali và phospho theo giai đoạn, lọc máu, xét nghiệm và kế hoạch cá nhân. Không chọn tự động mức thấp nhất của nhiều nguồn. |

Kết quả lần này bổ sung dữ liệu GI dùng cho nghiên cứu và căn cứ cập nhật về cá thể hóa dinh dưỡng. **Không có quy tắc nào được chuyển thành “đã phê duyệt lâm sàng”.** Trước phát hành, nhóm cần người có chuyên môn điền người duyệt, ngày duyệt, nguồn/phiên bản, dân số áp dụng, mục tiêu, đơn vị, toán tử và kết quả ca kiểm thử cho từng quy tắc; hiện các mục này chưa có quyết định duyệt thực.

## Rà soát GI và bổ sung dữ kiện 07/12/2026

[Báo cáo rà soát](glycemic/REVIEW_REPORT.md) ghi đủ 175 dòng ban đầu, 4 hiệu chỉnh ngoài hàng đợi, mức độ kiểm chứng nguồn và các điểm còn vướng của từng nhóm bệnh. 66 dòng được giải quyết thành ứng viên không có nghĩa đã phù hợp cho mọi người đái tháo đường. Các dữ kiện mới về dầu tinh luyện, net carbs, cam thảo, bổ sung vitamin C, dry weight và dịch từ món ăn vẫn là tham chiếu; việc bật quy tắc mới cần được duyệt phạm vi và kiểm thử trong worker.
