import os
from typing import Dict, List, Optional, Tuple, Union
import os
import time
import openai
from openai import OpenAI
from typing import List, Dict


PROMPT_TEMPLATE = dict(
    RAG_PROMPT_TEMPALTE="""Use the context to answer the user's question. If you don't know the answer, just say you don't know.
        Question: {question}
        Reference context:
        ···
        {context}
        ···
        If the given context does not allow you to answer, please answer that there is no such content in the database and you don't know.
        Useful answer:"""
)


class BaseModel:
    def __init__(self, path: str = '') -> None:
        self.path = path

    def chat(self, prompt: str, history: List[dict], content: str) -> str:
        pass

    def load_model(self):
        pass

class OpenAIChat(BaseModel):
    def __init__(self, path: str = '', model: str = "gpt-3.5-turbo-1106") -> None:
        super().__init__(path)
        self.model = model

    def chat(self, prompt: str, history: List[dict], content: str) -> str:
        from openai import OpenAI
        client = OpenAI()
        client.api_key = os.getenv("OPENAI_API_KEY")   
        client.base_url = os.getenv("OPENAI_BASE_URL")
        history.append({'role': 'user', 'content': PROMPT_TEMPLATE['RAG_PROMPT_TEMPALTE'].format(question=prompt, context=content)})
        response = client.chat.completions.create(
            model=self.model,
            messages=history,
            max_tokens=150,
            temperature=0.1
        )
        return response.choices[0].message.content

class InternLMChat(BaseModel):
    def __init__(self, path: str = '') -> None:
        super().__init__(path)
        self.load_model()

    def chat(self, prompt: str, history: List = [], content: str='') -> str:
        prompt = PROMPT_TEMPLATE['InternLM_PROMPT_TEMPALTE'].format(question=prompt, context=content)
        response, history = self.model.chat(self.tokenizer, prompt, history)
        return response


    def load_model(self):
        import torch
        from transformers import AutoTokenizer, AutoModelForCausalLM
        self.tokenizer = AutoTokenizer.from_pretrained(self.path, trust_remote_code=True)
        self.model = AutoModelForCausalLM.from_pretrained(self.path, torch_dtype=torch.float16, trust_remote_code=True).cuda()

class DashscopeChat(BaseModel):
    def __init__(self, path: str = '', model: str = "qwen-turbo") -> None:
        super().__init__(path)
        self.model = model

    def chat(self, prompt: str, history: List[Dict], content: str) -> str:
        import dashscope
        dashscope.api_key = os.getenv("DASHSCOPE_API_KEY")
        history.append({'role': 'user', 'content': PROMPT_TEMPLATE['RAG_PROMPT_TEMPALTE'].format(question=prompt, context=content)})
        response = dashscope.Generation.call(
            model=self.model,
            messages=history,
            result_format='message',
            max_tokens=150,
            temperature=0.1
        )
        return response.output.choices[0].message.content
    

class ZhipuChat(BaseModel):
    def __init__(self, path: str = '', model: str = "glm-4") -> None:
        super().__init__(path)
        from zhipuai import ZhipuAI
        self.client = ZhipuAI(api_key=os.getenv("ZHIPUAI_API_KEY"))
        self.model = model

    def chat(self, prompt: str, history: List[Dict], content: str) -> str:
        history.append({'role': 'user', 'content': PROMPT_TEMPLATE['RAG_PROMPT_TEMPALTE'].format(question=prompt, context=content)})
        response = self.client.chat.completions.create(
            model=self.model,
            messages=history,
            max_tokens=150,
            temperature=0.1
        )
        return response.choices[0].message


class DeepSeekChat(BaseModel):
    def __init__(self, path: str = '', model: str = "deepseek-r1-250528") -> None:
        super().__init__(path)
        self.model = model
        self.client = OpenAI(
            api_key="", #Your API key here
            base_url="https://ark.cn-beijing.volces.com/api/v3"
        )

    def chat(self, prompt: str, history: List[Dict] = [], content: str = '') -> str:
        formatted_prompt = PROMPT_TEMPLATE['RAG_PROMPT_TEMPALTE'].format(question=prompt, context=content)
        
        messages = [{"role": "system", "content": "You are a knowledgeable AI medical assistant that responds based on the context provided."}]
        messages.extend(history)
        messages.append({"role": "user", "content": formatted_prompt})
        start_time = time.time()
        try:
            response = self.client.chat.completions.create(
                model=self.model,
                messages=messages,
                temperature=0.1,
                max_tokens=5000,
                # top_p=1,  
                # frequency_penalty=0,
                # presence_penalty=0
            )
            end_time = time.time()
            print(f"DeepSeek API Time: {end_time - start_time:.2f}s")

            return response.choices[0].message.content if response.choices else "ERROR."
        except openai.error.Timeout as e:
            print(f"DeepSeekChat ERROR.: {e}")
            return "ERROR."
        except Exception as e:
            print(f"DeepSeekChat API ERROR. {e}")
            return "API ERROR."
