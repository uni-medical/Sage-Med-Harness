// LOCKED: false
import {readFile} from 'node:fs/promises'
// 独立手算期望，不调用生成插件。运行者只向 Agent 工作区复制 data.json 和 task.md。
export const expected={eligible_ids:['p01','p03','p05','p06','p07','p08'],baseline_mg_dl:{p01:1,p03:2,p05:null,p06:0.75,p07:null,p08:1.25},missing_baseline_ids:['p05','p07'],readmitted_ids:['p01','p03','p08'],readmission_rate:0.5,baseline_mean_mg_dl:1.25,baseline_median_mg_dl:1.125,duplicate_lab_rows:1,invalid_lab_rows:5}
function equal(a,b){if(typeof b==='number')return typeof a==='number'&&Number.isFinite(a)&&Math.abs(a-b)<1e-6;if(Array.isArray(b))return Array.isArray(a)&&a.length===b.length&&b.every((v,i)=>equal(a[i],v));if(b&&typeof b==='object')return a&&typeof a==='object'&&Object.keys(b).every(k=>equal(a[k],b[k]))&&Object.keys(a).length===Object.keys(b).length;return a===b}
/** 数据：实际 answer.json；算法：逐字段检查完整性与数值误差，保留缺失/格式错误。 */
export async function evaluate(path){let answer;try{answer=JSON.parse(await readFile(path,'utf8'))}catch(e){return{passed:0,total:9,complete:false,error:String(e)}}const fields=Object.fromEntries(Object.entries(expected).map(([key,value])=>[key,equal(answer[key],value)]));return{passed:Object.values(fields).filter(Boolean).length,total:9,complete:Object.values(fields).every(Boolean),fields,answer}}
