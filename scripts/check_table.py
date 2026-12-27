import re

t = open("answer.txt", encoding="utf-8").read()
lines = [line.strip() for line in t.split("\n")]
rows = [line for line in lines if line.count("|") >= 3]
data = [row for row in rows if not re.match(r"^\|?[\s:|-]+$", row)]
cells = [[cell.strip() for cell in row.strip().strip("|").split("|")] for row in data]
widths = {len(row) for row in cells}
flat = [cell for row in cells for cell in row]
print("tableRows", len(data), "widths", sorted(widths))
print("NA", sum(1 for cell in flat if cell.upper() == "NA"), "empty", sum(1 for cell in flat if cell == ""))
print("yearCells", sum(1 for cell in flat if re.fullmatch(r"(19|20)\d{2}", cell)))
print("areaCells", sum(1 for cell in flat if re.fullmatch(r"[\d.,]+", cell) and float(cell.replace(",", "") or 0) > 100))
print("header", " / ".join(cells[0]) if cells else "none")
