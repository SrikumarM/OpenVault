import { describe, expect, it } from "vitest";
import { mapColumns, parseCsv, toCsv } from "./csv";

describe("csv", () => {
  it("round-trips commas, quotes and line breaks", () => {
    const rows = [["a", "b,c", 'say "hi"', "line1\nline2"], ["", "x", "y", "z"]];
    expect(parseCsv(toCsv(rows))).toEqual(rows);
  });
  it("handles CRLF, a BOM and a missing final newline", () => {
    expect(parseCsv("\uFEFFa,b\r\n1,2")).toEqual([["a", "b"], ["1", "2"]]);
  });
  it("maps headers from common exports", () => {
    expect(mapColumns(["name", "url", "username", "password", "note"])).toEqual({ title: 0, url: 1, username: 2, password: 3, notes: 4 });
    expect(mapColumns(["Title", "Login_URI", "Login_Username", "Login_Password"])).toMatchObject({ title: 0, url: 1, username: 2, password: 3 });
  });
});
