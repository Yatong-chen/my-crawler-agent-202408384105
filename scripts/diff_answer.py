import json

rows = [json.loads(line) for line in open("agent_trace.jsonl", encoding="utf-8")]
answers = [str(r.get("content") or "") for r in rows if r.get("role") == "assistant" and len(str(r.get("content") or "")) > 0]
for index, text in enumerate(answers):
    print(index, "len", len(text), "nl", text.count("\n"), "literal_nl", text.count("\\n"), "pipes", text.count("|"))

final = open("answer.txt", encoding="utf-8").read()
print("answer len", len(final), "nl", final.count("\n"), "literal_nl", final.count("\\n"))
for index, text in enumerate(answers):
    flat = text.replace("\n", " ")
    print(index, "same_after_newline_to_space", flat.strip() == final.strip(), "same_raw", text.strip() == final.strip())
