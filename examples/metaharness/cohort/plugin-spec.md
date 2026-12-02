<!-- LOCKED: false -->

根据 HealthFlow 的 EHR 分析与数据质量治理思想，生成一个可复用的确定性 DSH 工具，支持合成住院队列分析。不是复现 HealthFlow 整套系统。

工具接收 JSON 对象 {admissions:[{patient_id,admission,discharge,age,discharge_status}],labs:[{lab_id,patient_id,time,value,unit}],window_hours?:24,readmission_days?:30}，输出 eligible_ids、baseline_mg_dl、missing_baseline_ids、readmitted_ids、readmission_rate、baseline_mean_mg_dl、baseline_median_mg_dl、duplicate_lab_rows、invalid_lab_rows。

算法规则：每人最早 admission 是 index，age>=18 且 discharge_status=alive 入组。后续入院仅作再入院依据。lab_id 按输入顺序先去重，重复行数单独计数。去重后的行如 value 不是有限正 number、单位不是 mg/dL 或 umol/L、time 不是有效日期，就计入 invalid_lab_rows。umol/L 除以88.4。基线窗为 index admission 至 min(admission+window_hours,discharge)，含两端。同人取窗内最早有效记录，同时间按lab_id字典序。禁止用窗外记录补缺失。再入院为另一条入院时间严格大于 index discharge 且不超过 discharge+readmission_days。率的分母为所有入组患者。均值中位数只用非缺失基线，空分母返回 null。所有ID数组排序。重复患者不是重复索引样本，null、0、负值、未知单位应严格处理。

baseline_mg_dl 必须包含全部入组患者，缺失基线显式填 null，不能省略键。工具不能读文件，调用者传入数据后取得计算结果。编写真实 node:test 测试，覆盖24小时时间边界、出院上界、30天边界、输入重复、缺失、零值、单位转换、空队列和时区时间戳。测试使用你独立构造的样本，不读取外部测试答案。不要调用任何模型或网络。对输入顶层结构和必须字段做严格校验。

执行反馈指出：上一版本把 labs 中的 null value 在顶层校验时直接抛错，这不符合数据审计语义。必须允许含 null、字符串、0、负数、未知单位和无效时间的记录进入流程，先按 lab_id 去重，再把这些记录计入 invalid_lab_rows。只有缺少顶层结构或必要字段才应作为输入格式错误。新增 null 和字符串值的独立期望测试，不能把它们丢弃或转换为0。
