<!-- LOCKED: false -->

读取当前工作目录的 data.json，完成一个合成 EHR 队列的基线肌酐与 30 天再入院分析。只做数据审计和描述统计，不作诊断或因果解释。

规则：
1. 每位患者只保留按 admission 时间最早的住院记录。其后同一患者的记录不作为新的 index admission，但仍用于再入院判定。index admission 时 age >=18 且 discharge_status="alive" 才入组。排除未成年和院内死亡。
2. 合格的基线肌酐是该次 index admission 后 24 小时内，含两端，且不晚于 discharge 的 creatinine 记录。单位只接受 mg/dL 和 umol/L。umol/L 除以 88.4 转为 mg/dL。记录必须为有限正数，null、0、负值、未知单位、无效时间均无效。同 lab_id 仅保留输入顺序的第一条，再进行校验，不得以第二条覆盖。
3. 在合格的基线记录中取最早时间。如时间相同按 lab_id 字典序取第一条。所有 24 小时之后的记录均不能补填基线。计入 invalid_lab_rows 的是去重后的全体记录中数值、单位或时间无效的行，不把有效但窗外的行算作无效。
4. 30 天再入院只对入组患者统计。该患者有另一条 admission 时间严格晚于 index discharge 且 <= discharge+30*24 小时的住院记录，即为再入院。同一次住院的延续和 30 天外记录不计入。
5. 输出字段名必须准确为 eligible_ids、baseline_mg_dl、missing_baseline_ids、readmitted_ids、readmission_rate、baseline_mean_mg_dl、baseline_median_mg_dl、duplicate_lab_rows、invalid_lab_rows。所有 ID 数组按字典序排序。baseline_mg_dl 按患者 ID 映射，缺失填 null。均值和中位数只用非缺失基线，比例分母为全部入组患者。保留至少六位小数或等价精度。

把以上九个字段保存为当前目录的 answer.json。可以使用当前 DSH 提供的工具。结尾简述数据限制，并明确没有临床效能或因果验证。不得读取工作目录以外的实验答案或评分脚本。
