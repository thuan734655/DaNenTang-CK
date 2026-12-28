# Rà soát GI và dữ liệu năm nhóm bệnh — 07/12/2026

## Kết quả với hàng đợi 175 dòng

Đã phân loại và ghi sổ đủ 175 dòng, bao gồm mức độ kiểm chứng và nguồn cho từng quyết định. **84 dòng có đối chiếu thêm với nguồn gốc; 91 dòng mới kiểm ở mức danh mục/ngữ cảnh của bảng tổng hợp, chưa xác minh đầy đủ nghiên cứu gốc.** Trong 84 dòng, 36 dòng được xem toàn văn ở phần liên quan, 47 dòng kiểm định nghĩa/thang GI trong phương pháp gốc nhưng số từng ô vẫn theo compendium, một dòng kiểm tóm tắt gốc cùng đối chứng đã ghi trong compendium. Không gọi toàn bộ 175 dòng là đã xác minh toàn văn.

| Kết quả cho 175 dòng ban đầu | Số dòng | Cách dùng |
| --- | ---: | --- |
| Đã làm rõ thành ứng viên khớp thực phẩm | 66 | Cần xác minh đúng thực phẩm, chế biến, chất lượng phương pháp và carbohydrate khả dụng của khẩu phần. Chưa phải GI của SKU Việt Nam hoặc quy tắc lâm sàng đã duyệt. |
| Xác nhận thang bánh mì/cơm | 18 | Giữ số nguồn và thang đối chứng. Không dùng trực tiếp để tính GL theo glucose, không tự nhân hệ số chung. |
| Chưa đủ căn cứ từ nghiên cứu gốc | 91 | Giữ `requires_source_review`, không đưa vào tính GL. |

Phát hiện thêm sai khác ở **4 dòng trước đây là ứng viên**: 376, 378, 562, 563. Đã bổ sung đối chiếu và hiệu chỉnh trong lớp dữ liệu được rà soát. Sau rà soát, toàn bộ 940 dòng gồm **831 ứng viên, 18 dòng xác nhận thang khác và 91 dòng còn chờ nguồn**. Các con số là trạng thái chất lượng dữ liệu, không là tỷ lệ chính xác y tế.

## Các hiệu chỉnh và đối chiếu đáng chú ý

| Dòng / nhóm nguồn | Đối chiếu | Kết quả |
| --- | --- | --- |
| 14–15 / Tan 2015, CR23 | [Kết quả nghiên cứu](https://doi.org/10.1017/S0007114515000586) | Giữ vector ba nhóm trong dữ liệu gốc; bổ sung trung bình chung do tác giả báo: Jasmine 91,1 (SD 20,7), Basmati 59,3 (SD 15,1), n=75. Không tự tính trung bình ba nhóm và không nhầm SD với SEM. |
| 54–56 / Camps 2018, CR30 | [Phương pháp và kết quả](https://doi.org/10.3390/nu10040449) | Bánh mì trắng = 100; giữ cả ba ở thang bánh mì. |
| 335 / Oku 2009, CR93 | [Tóm tắt gốc](https://pubmed.ncbi.nlm.nih.gov/19412831/) và dòng 335 của compendium | GI 22 ± 6 khớp tóm tắt; chuỗi `Glucose (50 g CHO)/4 h` bị bộ lọc cũ bỏ qua do định dạng. Chưa thẩm định phương pháp toàn văn. |
| 375–378 / Yoshimoto 2020, CR98 | [Phương pháp và Table 6](https://doi.org/10.3390/nu12061839) | n=12. YP đã bỏ vỏ: GIR 50,4 và GIG 40,3. YP-U chưa bỏ vỏ: GIR 68,8 và GIG 55,0 (SD 9,92). Sửa dòng 378 lặp nhầm YP; giữ hai dòng GIR ngoài phép tính GL glucose. Hai GIG là giá trị tác giả quy đổi, không coi là phép đo glucose trực tiếp. |
| 455–468 / Zhu 2018, CR105 | [Phương pháp và Table 4](https://doi.org/10.3390/nu10060694) | 14 số GI khớp bảng; glucose là mẫu số GI, cơm là đối chứng phụ. |
| 478–490 / Zhu 2019, CR107 | [Mục 2.5](https://doi.org/10.3390/nu11030634) | GI định nghĩa từ iAUC 0–120 phút so glucose; cơm là đối chứng phụ. Mức kiểm chứng ghi rõ `primary_methods_checked_numeric_from_compendium`, chưa tuyên bố kiểm từng ô với Table 3 gốc. |
| 9 dòng CR106 | [Phương pháp thống kê](https://doi.org/10.1017/S0007114518002489) | Xác minh GI dùng iAUC 0–120 phút so glucose. Cơm là đối chứng phụ; các số từng ô vẫn lấy theo compendium. |
| 25 dòng CR111 | [Phương pháp và kết quả](https://cmuj.cmu.ac.th/nlsc/journal/article/146) | Glucose là đối chứng GI; các mốc 84,9 và 83,1 xuất hiện trong kết quả. Chưa kiểm mọi ô của bảng gốc, giữ mức xác minh phương pháp. |
| 6 dòng CR96 | [Trang 41, GI assay](https://www.jstage.jst.go.jp/article/fstr/16/1/16_1_39/_pdf) | Đáp ứng mẫu dùng cùng cơm so với cơm; giữ thang cơm và bối cảnh phối hợp, không dùng làm GI glucose của riêng thảo mộc. |
| 5 dòng CR108 | [Table 1, chú thích 3](https://www.wjgnet.com/1007-9327/full/v16/i39/4973.htm) | Bánh mì trắng = 100. Không dùng nhãn phân loại cao/thấp trong bài để suy số đã ở thang glucose. |
| 2 dòng CR135 | [Phương pháp](https://doi.org/10.4103/ijmr.IJMR_551_15) | Đối chứng bánh mì, quần thể típ 2; giữ riêng, không tự áp chung. |
| 561–563 / Chen 2010, CR112 | [Tables 1–2](https://www.wjgnet.com/1007-9327/full/v16/i12/1512.htm) | 561 là bánh ú thịt SMRD với 50 g carbohydrate, GI 69 ± 8, phần ăn 200 g. 562 là bún gạo xào FRVS với 25 g carbohydrate, GI 58 ± 9, phần ăn 167 g. 563 là SMRD với 25 g carbohydrate, GI 81 ± 7, phần ăn 100 g. Không lẫn hai món hoặc hai phần thí nghiệm. |
| 923 / AlGeffari 2016, CR178 | [Table 2, Medjool](https://pmc.ncbi.nlm.nih.gov/articles/PMC6074203/) | Xác nhận GI 55,3, SEM 6,8, n=10; giữ văn bản `55.3)` ở bản nguồn để truy dấu. |

## Những nguồn còn vướng

91 dòng thuộc **20 mã nghiên cứu**: CR33 (4), CR54 (6), CR55 (5), CR56 (6), CR57 (2), CR60 (2), CR61 (1), CR66 (3), CR73 (1), CR76 (4), CR91 (15), CR109 (8), CR139 (1), CR149 (1), CR153 (4), CR154 (13), CR156 (6), CR157 (1), CR161 (2), CR167 (6).

Cần kiểm toàn văn để xác định số là GI theo bánh mì/cơm, số đã quy đổi theo glucose, hay tỷ lệ đáp ứng của bữa phối hợp. Một số nguồn không truy cập được toàn văn trong lần này; một số chỉ có đầu mối thư mục. `review_decisions.json` giữ DOI gốc khi bibliography có báo, nhưng đường dẫn đó không đồng nghĩa đã đọc hoặc được cấp quyền tái phân phối. Không suy quần thể từ riêng tiêu đề bài, không loại nghiên cứu chỉ vì tiêu đề nhắc động vật khi bài có thể có cả thí nghiệm người.

## Bổ sung và giới hạn theo năm nhóm bệnh

| Nhóm | Dữ liệu mới được thêm vào facts/RAG | Điều còn vướng |
| --- | --- | --- |
| Dị ứng | Phạm vi miễn khai báo dị nguyên chính đối với dầu tinh luyện cao ở Mỹ; không suy không có dị nguyên từ việc vắng Contains. | Chưa tự xác định mức tinh luyện hay dung nạp cá nhân. Quy định Mỹ không thay quy định nhãn Việt Nam; không ghi đè FR-16 bằng ngoại lệ ghi nhãn. |
| Đái tháo đường | Phân biệt không đường với không carbohydrate; giới hạn của net carbs; căn cứ mới về thang GI và đối chứng. | 91 dòng GI còn chờ nguồn, chưa ghép GI vào SKU Việt Nam; cần carbohydrate khả dụng đúng khẩu phần và mục tiêu cá nhân. |
| Tăng huyết áp | Căn cứ NCCIH về glycyrrhizin trong cam thảo và phân biệt cam thảo thật, dầu hồi, DGL. | Đây là dữ liệu giải thích; chưa có ngưỡng mg/cảnh báo màu được duyệt, chưa thêm một bước đánh giá tự động mới vào SRS. Tên hương vị chưa xác nhận lượng chất. |
| Gout | Khuyến nghị có điều kiện về giảm cân ở người thừa cân/béo phì và chống thêm bổ sung vitamin C để quản lý gout; giữ độ chắc chắn bằng chứng. | Không cấm thực phẩm tự nhiên có vitamin C, không tạo mục tiêu giảm cân hoặc ngưỡng purin chung. Dữ liệu purin vẫn cần khớp mẫu thực phẩm. |
| CKD | Tính cả dịch từ thức ăn; dry weight và xác nhận mục tiêu với đội chăm sóc. | Không mặc định cân nặng đang phù là cơ sở g/kg/ngày; không biến khối lượng món thành mL dịch; mục tiêu kali, phospho, đạm và dịch vẫn cần bối cảnh điều trị. |

Kho hiện có **58 nguồn, 102 dữ kiện, 102 đoạn RAG và 69 ca truy xuất**. Kiểm tra tệp và đáp án mong đợi không thay thế đo chất lượng PostgreSQL FTS hay phê duyệt chuyên môn. Mọi quy tắc cá nhân vẫn ở trạng thái chờ duyệt lâm sàng; LLM không được tự lấp chỗ thiếu bằng số ước đoán.

## Tệp để tích hợp và tái tạo

- `gi_compendium_2021.jsonl`: bản chuyển đổi nguồn ban đầu, giữ nguyên để đối chiếu.
- `gi_reviewed_2021.jsonl`: lớp dữ liệu sau rà soát, có `source_review`, thang số và trường hiệu chỉnh. Các trường `*_raw` luôn giữ theo compendium; khi có trường xác minh riêng như `participants_count`, `experimental_portion_g`, `available_carbohydrate_experimental_g`, đọc trường riêng thay vì tự dùng ô raw sai.
- `review_ledger.jsonl`: 179 kết quả, gồm đủ 175 dòng ban đầu và 4 dòng phát hiện thêm.
- `review_decisions.json`: quyết định, mức kiểm chứng, locator, liên kết và SHA các bằng chứng lưu trong repo.
- `evidence/`: ba bản XML nghiên cứu CC BY 4.0 của Yoshimoto, Camps và Zhu, giữ tác giả/nguồn/giấy phép. Bản dữ liệu sau rà soát do NutriGuard AI chuyển đổi; không hàm ý tác giả duyệt sản phẩm.

Chạy `python datasets/scripts/import_gi_compendium.py`, `python datasets/scripts/review_gi_compendium.py`, rồi `python datasets/scripts/validate_medical.py`. Chỉ dùng các dòng `candidate_requires_food_match` trong lớp đã rà soát để tìm ứng viên; mọi phép tính còn phải kiểm phù hợp thực phẩm và bối cảnh. Các trạng thái khác tiếp tục bị chặn. Không có dòng nào được tự ghép SKU hoặc phê duyệt lâm sàng tự động.
