"""Print the decrypted replies of one client run: the streamed deltas joined, reasoning and answer apart.

  python3 reply.py <run dir>

@pipeline routstr-node
"""

import json
import pathlib
import sys


def joined(path: pathlib.Path) -> tuple[str, str]:
    parts: dict[str, list[str]] = {"reasoning_content": [], "content": []}
    for line in path.read_text().splitlines():
        if not line.startswith("data: {"):
            continue
        for choice in json.loads(line[6:]).get("choices", []):
            for key, out in parts.items():
                out.append(choice.get("delta", {}).get(key) or "")
    return "".join(parts["reasoning_content"]), "".join(parts["content"])


for path in sorted(pathlib.Path(sys.argv[1]).glob("response-*.txt")):
    reasoning, answer = joined(path)
    print(f"--- {path.stem}\n[reasoning] {reasoning.strip()}\n[answer] {answer.strip() or '(none: out of tokens)'}")
