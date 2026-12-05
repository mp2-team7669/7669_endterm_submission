import json
import sys

import mlx.core as mx

if sys.argv[1] == "--probe":
    assert mx.default_device() == mx.gpu
    print((mx.array([1]) + 1).item())
    sys.exit(0)

from mlx_lm import generate, load
from mlx_lm.sample_utils import make_logits_processors, make_sampler


def respond(request):
    messages = request["messages"]
    if request.get("responseSchema"):
        instruction = "\nReturn only JSON matching this schema: " + json.dumps(request["responseSchema"])
        if messages[0]["role"] == "system":
            messages[0]["content"] += instruction
        else:
            messages.insert(0, {"role": "system", "content": instruction})
    tokens = tokenizer.apply_chat_template(messages, add_generation_prompt=True, tokenize=True)
    max_tokens = min(request.get("maxTokens", 1024), 1024, 4096 - len(tokens))
    if max_tokens <= 0:
        return {"ok": False, "error": "The prompt exceeds the local model context limit."}
    content = generate(
        model, tokenizer, prompt=tokens, max_tokens=max_tokens,
        sampler=make_sampler(temp=0.2),
        logits_processors=make_logits_processors(repetition_penalty=1.15, repetition_context_size=64),
    )
    return {"ok": True, "content": content}


try:
    model, tokenizer = load(sys.argv[1], tokenizer_config={"trust_remote_code": False, "fix_mistral_regex": True})
except Exception:
    print(json.dumps({"ok": False, "error": "MLX could not load the local model."}))
    sys.exit(1)

for line in sys.stdin:
    try:
        response = respond(json.loads(line))
    except Exception:
        response = {"ok": False, "error": "MLX could not complete this prompt."}
    print(json.dumps(response), flush=True)
