import json

t = open("answer.txt", encoding="utf-8").read()
print("chars", len(t), "newlines", t.count("\n"), "pipes", t.count("|"), "fences", t.count("```"))
print("giveup", t.strip().startswith("无法确认"), "semicolons", t.count("；") + t.count(";"))
print("has_markdown_header_hint", t.count("---"))

rows = [json.loads(line) for line in open("agent_trace.jsonl", encoding="utf-8")]
print("turns", len(rows))
for r in rows:
    if r.get("role") == "assistant":
        content = str(r.get("content") or "")
        print("assistant", len(content), "nl", content.count("\n"), "pipes", content.count("|"))
