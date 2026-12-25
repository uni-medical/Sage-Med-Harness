# -*- coding: utf-8 -*-
"""
Concurrent main program for DeLiriuMAgents.

Notes:
1. Keep your existing get_prompt(...) content unchanged and paste it into the corresponding location in this file.
2. The three specialist agents are executed concurrently.
3. Multiple RAG queries are executed concurrently.
4. Patients are still processed sequentially. Concurrent processing of multiple patients is not recommended,
   to avoid API rate limits, disordered logs, and difficulty in tracing results.
"""

import os
import re
import ast
import json
import time
import sys
import platform
import traceback
import subprocess
from typing import Any, Dict, List, Tuple, Optional
from concurrent.futures import ThreadPoolExecutor, as_completed

import pandas as pd
from openai import OpenAI

from RAG.VectorBase import VectorStore
from RAG.LLM import DeepSeekChat
from RAG.Embeddings import ZhipuEmbedding


# =========================================================
# 0. Basic configuration
# =========================================================
API_KEY = "XXX"  # Your API key here
BASE_URL = "https://dashscope.aliyuncs.com/compatible-mode/v1" # Your API service here, e.g. Aliyun
MODEL_NAME = "deepseek-r1-0528" #The model name for LLM inference, e.g. "deepseek-r1-0528" for Aliyun.

# RAG vector database path
RAG_STORAGE_PATH = "../storage"


# Input and output files
INPUT_FILE = "X1.csv"
OUTPUT_FILE = "X2.csv"


# Input column names
ID_COL = "ID"
EHR_COL = "MedPrompt"
DRP_COL = "predicted_proba"
DPR_COL = "predicted_label"
TRUE_LABEL_COL = "Delirium Positive"

# Concurrency parameters
MAX_SPECIALIST_WORKERS = 3
MAX_RAG_WORKERS = 6

# LLM retry settings
MAX_LLM_RETRY = 3
RETRY_SLEEP_SECONDS = 5

# Whether to overwrite the output file
OVERWRITE_OUTPUT = True

# Whether to print the final report in the console
PRINT_FINAL_REPORT = False

import os

print("Current working directory:", os.getcwd())
print("Absolute path of RAG_STORAGE_PATH:", os.path.abspath(RAG_STORAGE_PATH))
print("Does the storage directory exist:", os.path.exists(RAG_STORAGE_PATH))
print("Does vectors.json exist:", os.path.exists(os.path.join(RAG_STORAGE_PATH, "vectors.json")))


MCS_DATA = 0.797  # Replace with your model confidence score, e.g. 0.797

# Here is an example KFI_DATA:
KFI_DATA = """TOP15  Features:
1. Mechanical Ventilation Use
2. Glasgow Coma Scale (GCS) Score Verbal
3. Glasgow Coma Scale (GCS) Score Eyes
4. Invasive Procedures Use
5. Antibiotic Use
6. Age
7. Sedative Use
8. Oxygen Saturation (SpO2)
9. White Blood Cell Count (WBC)
10. Hypertension 
11. Creatinine
12. Platelet
13. Calcium
14. Modified Early Warning Score (MEWS) 
15. Blood Urea Nitrogen (BUN) 
"""
# Key feature list for model interpretation. Replace with the names of the 15 variables used in your study.


# =========================================================
# 1. Utility functions
# =========================================================
def now() -> float:
    return time.perf_counter()


def timed_call(func, *args, **kwargs) -> Tuple[Any, float]:
    t0 = now()
    result = func(*args, **kwargs)
    elapsed = now() - t0
    return result, elapsed


def ensure_parent_dir(file_path: str) -> None:
    parent = os.path.dirname(file_path)
    if parent:
        os.makedirs(parent, exist_ok=True)


def create_openai_client() -> OpenAI:
    if not API_KEY:
        raise ValueError("API_KEY was not detected. Please set the DASHSCOPE_API_KEY environment variable first.")
    return OpenAI(api_key=API_KEY, base_url=BASE_URL)


def LLM(system_message: str, user_message: str) -> str:
    """
    For thread safety, a new client is created for each call.
    This is more stable when specialist agents are executed concurrently.
    """
    last_error = None

    for attempt in range(MAX_LLM_RETRY):
        try:
            client = create_openai_client()
            completion = client.chat.completions.create(
                model=MODEL_NAME,
                messages=[
                    {"role": "system", "content": system_message},
                    {"role": "user", "content": user_message}
                ]
            )
            assistant_reply = completion.choices[0].message.content
            if assistant_reply:
                return assistant_reply
            last_error = "message is empty"

        except Exception as e:
            last_error = f"Failed to retrieve message: {e}"

        if attempt < MAX_LLM_RETRY - 1:
            print(f"Attempt {attempt + 1} failed to retrieve message. Retrying after {RETRY_SLEEP_SECONDS} seconds...")
            time.sleep(RETRY_SLEEP_SECONDS)

    return str(last_error)


def to_serializable(obj: Any) -> Any:
    if isinstance(obj, (dict, list, str, int, float, bool)) or obj is None:
        return obj
    return str(obj)


def get_system_info() -> Dict[str, Any]:
    """
    Record runtime environment information for runtime profiling reports.
    """
    info = {
        "os": platform.platform(),
        "python_version": sys.version.replace("\n", " "),
        "processor": platform.processor(),
        "machine": platform.machine(),
        "api_backend": f"{BASE_URL} | model={MODEL_NAME}",
        "deployment_mode": "API",
        "runtime_note": "Wall-clock time may be affected by network latency, API queueing, and remote inference load."
    }

    # CPU / RAM
    try:
        import psutil
        info["cpu_logical_count"] = psutil.cpu_count(logical=True)
        info["cpu_physical_count"] = psutil.cpu_count(logical=False)
        vm = psutil.virtual_memory()
        info["ram_total_gb"] = round(vm.total / (1024 ** 3), 2)
    except Exception as e:
        info["psutil_error"] = str(e)

    # GPU
    gpu_info = []
    try:
        result = subprocess.run(
            [
                "nvidia-smi",
                "--query-gpu=name,memory.total",
                "--format=csv,noheader,nounits"
            ],
            capture_output=True,
            text=True,
            check=True
        )
        lines = [x.strip() for x in result.stdout.splitlines() if x.strip()]
        for line in lines:
            parts = [p.strip() for p in line.split(",")]
            if len(parts) >= 2:
                gpu_info.append({
                    "gpu_name": parts[0],
                    "gpu_memory_mb": parts[1]
                })
    except Exception:
        pass

    info["gpus"] = gpu_info if gpu_info else "Not available / no NVIDIA GPU / nvidia-smi not found"
    return info


def save_system_info(meta_path: str, system_info: Dict[str, Any]) -> None:
    ensure_parent_dir(meta_path)
    with open(meta_path, "w", encoding="utf-8") as f:
        json.dump(system_info, f, ensure_ascii=False, indent=2)


def append_one_row_to_csv(output_file: str, row_dict: Dict[str, Any]) -> None:
    ensure_parent_dir(output_file)
    df_out = pd.DataFrame([row_dict])
    write_header = not os.path.exists(output_file)
    df_out.to_csv(output_file, mode="a", index=False, header=write_header)


def safe_get(row: pd.Series, col: str, default=None):
    return row[col] if col in row.index else default


def clean_query_text(q: str) -> str:
    q = str(q).strip()
    q = q.strip("[]")
    q = q.strip()
    q = q.strip("\"'")
    q = re.sub(r"^\d+\.\s*", "", q)
    return q.strip()


def parse_query_list_from_text(query_lists_text: str) -> List[str]:
    """
    Robustly extract a Python list from the DDA stage 1 output.
    ast.literal_eval is used first. If it fails, fallback parsing is used.
    """
    if query_lists_text is None:
        return []

    text = str(query_lists_text).strip()
    if not text:
        return []

    # First, find the outermost [...]
    match = re.search(r"\[[\s\S]*\]", text)
    candidate = match.group(0) if match else text

    # Option 1: parse directly as a Python list
    try:
        parsed = ast.literal_eval(candidate)
        if isinstance(parsed, list):
            queries = [clean_query_text(x) for x in parsed if str(x).strip()]
            return [q for q in queries if q]
    except Exception:
        pass

    # Option 2: extract quoted strings
    quoted = re.findall(r'["“](.*?)["”]', candidate, flags=re.S)
    quoted = [clean_query_text(x) for x in quoted if clean_query_text(x)]
    if quoted:
        return quoted

    # Option 3: roughly split by newlines or semicolons
    rough_parts = re.split(r"[\n;]+", candidate)
    rough_parts = [clean_query_text(x) for x in rough_parts if clean_query_text(x)]
    return rough_parts


# =========================================================
# 2. Prompt functions
# ========================================================= 
# Note:
# The complete prompt templates used by all AI agents are provided in the peer-review
# supplementary file "Supplementary Material Clean", Note S1: "Prompts of AI Agents".
# As the manuscript is currently under peer review, reviewers can access the full
# prompt content in the submitted supplementary material.

# In this public code version, the detailed prompt text is not duplicated here.
# This function preserves the original prompt-generation interface and the overall
# multi-agent framework structure.

def get_prompt(agent_type, ehr_text, DRP, DPR, KFI, MCS, Report_ML, Report_E, Report_N, Report_P, RAGresponses):
    """
    Generate prompts for different agents, including the system prompt and user prompt.

    Note:
    The complete prompt templates used by all AI agents are provided in the peer-review
    supplementary file "Supplementary Material Clean", Note S1: "Prompts of AI Agents".
    As the manuscript is currently under peer review, reviewers can access the full
    prompt content in the submitted supplementary material.

    In this public code version, the detailed prompt text is not duplicated here.
    This function preserves the original prompt-generation interface and the overall
    multi-agent framework structure.
    """

    if agent_type == "ModelDoctorAgent":
        prompt_system = f"""
Agent: ModelDoctorAgent.

Please refer to Supplementary Material Clean, Note S1: "Prompts of AI Agents" for the
complete user prompt, reasoning structure, and decision-tag format used in the study.
"""
        prompt_user = f"""
Agent: ModelDoctorAgent.

Input variables:
- Delirium Risk Probability: {DRP}
- Prediction Result: {DPR}
- Model Confidence Score: {MCS}
- Key Feature List: {KFI}

Please refer to Supplementary Material Clean, Note S1: "Prompts of AI Agents" for the
complete user prompt and output format used in the study.
"""

    elif agent_type == "EmergencyDoctorAgent":
        prompt_system = f"""
Agent: EmergencyDoctorAgent.

Please refer to Supplementary Material Clean, Note S1: "Prompts of AI Agents" for the
complete user prompt, reasoning structure, and decision-tag format used in the study.
"""
        prompt_user = f"""
Agent: EmergencyDoctorAgent.

Input variables:
- Patient EHR Text: {ehr_text}
- Machine Learning Model Prediction Result: {DPR}
- Machine Learning Model Interpretive Report: {Report_ML}

Please refer to Supplementary Material Clean, Note S1: "Prompts of AI Agents" for the
complete user prompt, reasoning structure, and decision-tag format used in the study.
"""

    elif agent_type == "NeurologyDoctorAgent":
        prompt_system = f"""
Agent: NeurologyDoctorAgent.
Please refer to Supplementary Material Clean, Note S1: "Prompts of AI Agents" for the
complete user prompt, reasoning structure, and decision-tag format used in the study.
"""
        prompt_user = f"""
Agent: NeurologyDoctorAgent.

Input variables:
- Patient EHR Text: {ehr_text}
- Machine Learning Model Prediction Result: {DPR}
- Machine Learning Model Interpretive Report: {Report_ML}

Please refer to Supplementary Material Clean, Note S1: "Prompts of AI Agents" for the
complete user prompt, neurological reasoning framework, and decision-tag format used
in the study.
"""

    elif agent_type == "PsychiatryDoctorAgent":
        prompt_system = f"""
Agent: PsychiatryDoctorAgent.
Please refer to Supplementary Material Clean, Note S1: "Prompts of AI Agents" for the
complete user prompt, reasoning structure, and decision-tag format used in the study.
"""
        prompt_user = f"""
Agent: PsychiatryDoctorAgent.

Input variables:
- Patient EHR Text: {ehr_text}
- Machine Learning Model Prediction Result: {DPR}
- Machine Learning Model Interpretive Report: {Report_ML}

Please refer to Supplementary Material Clean, Note S1: "Prompts of AI Agents" for the
complete user prompt, psychiatric reasoning framework, and decision-tag format used
in the study.
"""

    elif agent_type == "DeliriumDecisionAgent1":
        prompt_system = f"""
Agent: DeliriumDecisionAgent1.
Please refer to Supplementary Material Clean, Note S1: "Prompts of AI Agents" for the
complete user prompt, reasoning structure, and decision-tag format used in the study.
"""
        prompt_user = f"""
Agent: DeliriumDecisionAgent1.

Input variables:
- Emergency Physician Report: {Report_E}
- Neurology Physician Report: {Report_N}
- Psychiatry Physician Report: {Report_P}

Please refer to Supplementary Material Clean, Note S1: "Prompts of AI Agents" for the
complete user prompt and query-generation format used in the study.
"""

    elif agent_type == "DeliriumDecisionAgent2":
        prompt_system = f"""
Agent: DeliriumDecisionAgent2.
Please refer to Supplementary Material Clean, Note S1: "Prompts of AI Agents" for the
complete user prompt, reasoning structure, and decision-tag format used in the study.
"""
        prompt_user = f"""
Agent: DeliriumDecisionAgent2.

Input variables:
- Electronic Health Record: {ehr_text}
- Machine Learning Prediction Report: {Report_ML}
- Emergency Physician Report: {Report_E}
- Neurology Physician Report: {Report_N}
- Psychiatry Physician Report: {Report_P}
- Medical Evidence Queries and Retrieved Results: {RAGresponses}

Please refer to Supplementary Material Clean, Note S1: "Prompts of AI Agents" for the
complete user prompt and final report format used in the study.
"""

    else:
        raise ValueError("Unknown agent type")

    return prompt_system, prompt_user


# =========================================================
# 3. Agents, with interfaces kept as unchanged as possible
# =========================================================
class ModelDoctorAgent:
    """Agent for calling and interpreting machine learning model prediction results."""
    def predict(self, ehr_text, DRP, DPR, KFI, MCS, Report_ML=None, Report_E=None, Report_N=None, Report_P=None, RAGresponses=None):
        print("ModelDoctorAgent starts answering.")
        prompt_system, prompt_user = get_prompt("ModelDoctorAgent", ehr_text, DRP, DPR, KFI, MCS, Report_ML, Report_E, Report_N, Report_P, RAGresponses)
        report = LLM(system_message=prompt_system, user_message=prompt_user)
        print("ModelDoctorAgent has finished answering.")
        return report


class EmergencyDoctorAgent:
    """Agent that simulates an emergency physician."""
    def predict(self, ehr_text, DRP=None, DPR=None, KFI=None, MCS=None, Report_ML=None, Report_E=None, Report_N=None, Report_P=None, RAGresponses=None):
        print("EmergencyDoctorAgent starts answering.")
        prompt_system, prompt_user = get_prompt("EmergencyDoctorAgent", ehr_text, DRP, DPR, KFI, MCS, Report_ML, Report_E, Report_N, Report_P, RAGresponses)
        report = LLM(system_message=prompt_system, user_message=prompt_user)
        print("EmergencyDoctorAgent has finished answering.")
        return report


class NeurologyDoctorAgent:
    """Agent that simulates a neurologist."""
    def predict(self, ehr_text, DRP=None, DPR=None, KFI=None, MCS=None, Report_ML=None, Report_E=None, Report_N=None, Report_P=None, RAGresponses=None):
        print("NeurologyDoctorAgent starts answering.")
        prompt_system, prompt_user = get_prompt("NeurologyDoctorAgent", ehr_text, DRP, DPR, KFI, MCS, Report_ML, Report_E, Report_N, Report_P, RAGresponses)
        report = LLM(system_message=prompt_system, user_message=prompt_user)
        print("NeurologyDoctorAgent has finished answering.")
        return report


class PsychiatryDoctorAgent:
    """Agent that simulates a psychiatrist."""
    def predict(self, ehr_text, DRP=None, DPR=None, KFI=None, MCS=None, Report_ML=None, Report_E=None, Report_N=None, Report_P=None, RAGresponses=None):
        print("PsychiatryDoctorAgent starts answering.")
        prompt_system, prompt_user = get_prompt("PsychiatryDoctorAgent", ehr_text, DRP, DPR, KFI, MCS, Report_ML, Report_E, Report_N, Report_P, RAGresponses)
        report = LLM(system_message=prompt_system, user_message=prompt_user)
        print("PsychiatryDoctorAgent has finished answering.")
        return report


class MedEvidenceAgent:
    """RAG agent for medical knowledge retrieval."""

    def query_one(self, query: str) -> str:
        """
        RAG retrieval and generation for a single query.
        Objects are created inside each task to improve stability during concurrent execution.
        """
        print(f"MedEvidenceAgent starts answering a single question: {query}")

        vector = VectorStore()
        vector.load_vector(RAG_STORAGE_PATH)

        embedding = ZhipuEmbedding()
        content_list = vector.query(query, EmbeddingModel=embedding, k=5)

        # Prevent errors when fewer than 5 results are returned
        content = "".join(content_list[:5]) if content_list else ""
        chat = DeepSeekChat()
        evidence = chat.chat(query, [], content)

        answer = f'#Support from the RAG Medical Knowledge Base for the question "{query}" is: "{evidence}"'
        print(answer)
        return answer

    def query(self, queries: List[str]) -> List[str]:
        """
        Keep the old interface: sequential version.
        """
        evidences = []
        print("MedEvidenceAgent starts answering sequentially.")
        for i, q in enumerate(queries):
            ans = self.query_one(q)
            evidences.append(ans)
            print(f"- MedEvidenceAgent has answered question {i+1} of {len(queries)}.")
        print("MedEvidenceAgent has finished answering.")
        return evidences

    def query_parallel(self, queries: List[str], max_workers: int = MAX_RAG_WORKERS) -> Tuple[List[str], Dict[str, float]]:
        """
        New concurrent RAG version.
        Returns:
        - evidences: kept in the same order as queries
        - rag_timings: runtime for each query
        """
        if not queries:
            return [], {}

        print(f"MedEvidenceAgent starts concurrent answering for {len(queries)} questions.")
        results = [None] * len(queries)
        rag_timings: Dict[str, float] = {}

        def _worker(idx: int, q: str):
            t0 = now()
            ans = self.query_one(q)
            elapsed = now() - t0
            return idx, ans, elapsed

        workers = min(max_workers, len(queries))
        with ThreadPoolExecutor(max_workers=workers) as executor:
            future_map = {
                executor.submit(_worker, idx, q): (idx, q)
                for idx, q in enumerate(queries)
            }

            for future in as_completed(future_map):
                idx, q = future_map[future]
                try:
                    _idx, ans, elapsed = future.result()
                    results[_idx] = ans
                    rag_timings[f"rag_query_{_idx+1}_sec"] = round(elapsed, 6)
                    print(f"- MedEvidenceAgent has completed question {_idx+1} concurrently: {q}")
                except Exception as e:
                    results[idx] = f'RAG error for query "{q}": {e}'
                    rag_timings[f"rag_query_{idx+1}_sec"] = -1.0
                    print(f"❌ Concurrent RAG execution failed for question {idx+1}: {q}. Error: {e}")

        print("MedEvidenceAgent has completed concurrent answering.")
        return results, rag_timings


class DeliriumDecisionAgent:
    """Expert agent responsible for summarizing reports and making the final delirium prediction."""

    def analyze_reports(self, ehr_text, DRP, DPR, KFI, MCS, Report_ML, Report_E, Report_N, Report_P, RAGresponses=None):
        print("DeliriumDecisionAgent starts summarizing specialist reports and generating the RAG query list.")
        prompt_system, prompt_user = get_prompt("DeliriumDecisionAgent1", ehr_text, DRP, DPR, KFI, MCS, Report_ML, Report_E, Report_N, Report_P, RAGresponses=None)
        query_lists = LLM(system_message=prompt_system, user_message=prompt_user)
        print("DeliriumDecisionAgent has finished generating the RAG query list.")
        return query_lists

    def readRAG(self, query_lists):
        """
        Keep the old interface: sequential version.
        """
        queries = parse_query_list_from_text(query_lists)
        med_agent = MedEvidenceAgent()
        ragresponses = med_agent.query(queries)
        return str(ragresponses)

    def readRAG_parallel(self, query_lists, max_workers: int = MAX_RAG_WORKERS):
        """
        New concurrent RAG scheduler.
        Returns:
        - parsed_queries
        - ragresponses_str
        - rag_timings
        """
        queries = parse_query_list_from_text(query_lists)
        med_agent = MedEvidenceAgent()
        ragresponses, rag_timings = med_agent.query_parallel(queries, max_workers=max_workers)
        return queries, str(ragresponses), rag_timings

    def generate_final_report(self, ehr_text, DRP, DPR, KFI, MCS, Report_ML, Report_E, Report_N, Report_P, RAGresponses):
        print("DeliriumDecisionAgent starts summarizing the reports from the three physician agents and RAG to generate the final prediction report.")
        prompt_system, prompt_user = get_prompt("DeliriumDecisionAgent2", ehr_text, DRP, DPR, KFI, MCS, Report_ML, Report_E, Report_N, Report_P, RAGresponses)
        report = LLM(system_message=prompt_system, user_message=prompt_user)
        print("DeliriumDecisionAgent has generated the final prediction report.")
        return report


# =========================================================
# 4. Concurrent scheduling functions
# =========================================================
def run_specialists_parallel(ehr_text, DRP, DPR, KFI, MCS, Report_ML) -> Tuple[Dict[str, str], Dict[str, float]]:
    """
    Run the three specialist physicians concurrently.
    Returns:
    - reports: {"Report_E": ..., "Report_N": ..., "Report_P": ...}
    - timings: runtime for each agent and wall-clock time
    """
    t_wall_start = now()

    def _run_emergency():
        agent = EmergencyDoctorAgent()
        return agent.predict(
            ehr_text, DRP, DPR, KFI, MCS,
            Report_ML, Report_E=None, Report_N=None, Report_P=None, RAGresponses=None
        )

    def _run_neurology():
        agent = NeurologyDoctorAgent()
        return agent.predict(
            ehr_text, DRP, DPR, KFI, MCS,
            Report_ML, Report_E=None, Report_N=None, Report_P=None, RAGresponses=None
        )

    def _run_psychiatry():
        agent = PsychiatryDoctorAgent()
        return agent.predict(
            ehr_text, DRP, DPR, KFI, MCS,
            Report_ML, Report_E=None, Report_N=None, Report_P=None, RAGresponses=None
        )

    task_map = {
        "Report_E": _run_emergency,
        "Report_N": _run_neurology,
        "Report_P": _run_psychiatry,
    }

    reports: Dict[str, str] = {}
    timings: Dict[str, float] = {}

    with ThreadPoolExecutor(max_workers=MAX_SPECIALIST_WORKERS) as executor:
        future_to_name = {
            executor.submit(timed_call, func): name
            for name, func in task_map.items()
        }

        for future in as_completed(future_to_name):
            name = future_to_name[future]
            result, elapsed = future.result()
            reports[name] = result
            timings[f"{name}_sec"] = round(elapsed, 6)

    timings["specialists_wall_sec"] = round(now() - t_wall_start, 6)
    return reports, timings


# =========================================================
# 5. Main pipeline, concurrent version
# =========================================================
def pipeline_parallel(ehr_text, DRP, DPR, KFI, MCS) -> Dict[str, Any]:
    """
    Concurrent pipeline for a single patient.
    Serial dependencies:
      ModelDoctor -> DDA1 -> DDA2
    Concurrent components:
      EPA / NPA / PPA
      Multiple RAG queries
    """
    total_start = now()
    print("Pipeline_parallel starts running!")

    timings: Dict[str, float] = {}

    # 1) ModelDoctorAgent
    model_agent = ModelDoctorAgent()
    Report_ML, elapsed = timed_call(
        model_agent.predict,
        ehr_text, DRP, DPR, KFI, MCS,
        None, None, None, None, None
    )
    timings["Report_ML_sec"] = round(elapsed, 6)

    # 2) Run three specialists concurrently
    specialist_reports, specialist_timings = run_specialists_parallel(
        ehr_text, DRP, DPR, KFI, MCS, Report_ML
    )
    timings.update(specialist_timings)

    Report_E = specialist_reports["Report_E"]
    Report_N = specialist_reports["Report_N"]
    Report_P = specialist_reports["Report_P"]

    # 3) DDA stage 1
    dda = DeliriumDecisionAgent()
    query_lists_raw, elapsed = timed_call(
        dda.analyze_reports,
        ehr_text, DRP, DPR, KFI, MCS, Report_ML, Report_E, Report_N, Report_P, None
    )
    timings["DDA_stage1_sec"] = round(elapsed, 6)

    # 4) Run multiple RAG queries concurrently
    rag_start = now()
    parsed_queries, RAGresponses, rag_timings = dda.readRAG_parallel(
        query_lists_raw,
        max_workers=MAX_RAG_WORKERS
    )
    timings["RAG_wall_sec"] = round(now() - rag_start, 6)
    timings["RAG_query_count"] = len(parsed_queries)
    timings.update(rag_timings)

    # 5) DDA stage 2
    final_report, elapsed = timed_call(
        dda.generate_final_report,
        ehr_text, DRP, DPR, KFI, MCS,
        Report_ML, Report_E, Report_N, Report_P, RAGresponses
    )
    timings["DDA_stage2_sec"] = round(elapsed, 6)

    # 6) Total runtime
    timings["pipeline_total_sec"] = round(now() - total_start, 6)

    print("Pipeline_parallel has finished running!")
    print(f"Total runtime: {timings['pipeline_total_sec']:.6f} seconds")

    if PRINT_FINAL_REPORT:
        print(final_report)

    return {
        "Report_ML": Report_ML,
        "Report_E": Report_E,
        "Report_N": Report_N,
        "Report_P": Report_P,
        "query_lists_raw": query_lists_raw,
        "parsed_queries": parsed_queries,
        "RAGresponses": RAGresponses,
        "final_report": final_report,
        "timings": timings
    }


# =========================================================
# 6. Process a single patient
# =========================================================
def process_one_patient(row: pd.Series, system_info: Dict[str, Any]) -> Dict[str, Any]:
    patient_id = safe_get(row, ID_COL, None)
    ehr_text_data = safe_get(row, EHR_COL, "")
    DRP_data = safe_get(row, DRP_COL, None)
    DPR_data = safe_get(row, DPR_COL, None)
    true_label = safe_get(row, TRUE_LABEL_COL, None)

    print(f">>> Start processing patient: ID = {patient_id}")

    reports = pipeline_parallel(
        ehr_text=ehr_text_data,
        DRP=DRP_data,
        DPR=DPR_data,
        KFI=KFI_DATA,
        MCS=MCS_DATA
    )

    output_row = row.to_dict()

    # Main outputs
    output_row.update({
        "ID": patient_id,
        "DRP": DRP_data,
        "DPR": DPR_data,
        "is_Delirium": true_label,
        "Report_ML": reports["Report_ML"],
        "Report_E": reports["Report_E"],
        "Report_N": reports["Report_N"],
        "Report_P": reports["Report_P"],
        "query_lists_raw": reports["query_lists_raw"],
        "parsed_queries": json.dumps(reports["parsed_queries"], ensure_ascii=False),
        "RAGresponses": reports["RAGresponses"],
        "final_report": reports["final_report"],
        "timings_json": json.dumps(reports["timings"], ensure_ascii=False),
        "system_info_json": json.dumps(system_info, ensure_ascii=False),
    })

    # Extract commonly used timing fields separately for easier downstream analysis
    timings = reports["timings"]
    for k, v in timings.items():
        output_row[k] = v

    print(f"✅ Patient ID = {patient_id} has been processed.")
    return output_row


# =========================================================
# 7. Main function for batch processing
# =========================================================
def process_csv(input_file: str, output_file: str) -> None:
    ensure_parent_dir(output_file)

    if OVERWRITE_OUTPUT and os.path.exists(output_file):
        os.remove(output_file)
        print(f"Old output file has been removed: {output_file}")

    df_patients = pd.read_csv(input_file)
    print(f"Input file successfully loaded: {input_file}")
    print(f"A total of {len(df_patients)} patients will be processed.")

    system_info = get_system_info()
    meta_path = os.path.splitext(output_file)[0] + "_runtime_meta.json"
    save_system_info(meta_path, system_info)
    print(f"Runtime environment information has been saved to: {meta_path}")

    for i, row in df_patients.iterrows():
        patient_id = safe_get(row, ID_COL, f"row_{i}")
        print(f"\n{'=' * 80}")
        print(f"Start processing patient {i+1}, ID = {patient_id}")

        try:
            output_row = process_one_patient(row, system_info)
            append_one_row_to_csv(output_file, output_row)
            print(f"✅ Patient {i+1} has been processed and appended to the output file.")

        except Exception as e:
            err_msg = traceback.format_exc()
            print(f"❌ Error occurred while processing patient ID = {patient_id}. This patient will be skipped. Error: {e}")
            print(err_msg)

            # Record the error for later debugging
            error_row = row.to_dict()
            error_row.update({
                "ID": patient_id,
                "error": str(e),
                "traceback": err_msg
            })
            append_one_row_to_csv(output_file, error_row)
            continue

    print("\n✅ All patients have been processed. Results have been saved.")


# =========================================================
# 8. Entry point
# =========================================================
if __name__ == "__main__":
    process_csv(INPUT_FILE, OUTPUT_FILE)