#!/usr/bin/env python3
"""Copies the app's storage and collaboration code into @formstr/sheets-sdk (common-packages), rewriting imports.

Usage: scripts/sync-sheets-sdk.py <path to common-packages>/packages/sheets-sdk
The SDK keeps these files identical to the app's (its README explains why); run this after changing any of them.
"""
import os, re, sys
APP = os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "src", "lib")
if len(sys.argv) != 2:
    sys.exit(__doc__)
SDK = os.path.join(os.path.abspath(sys.argv[1]), "src")
HEADER = "// Copied from the Formstr Sheets app (src/lib/{src}); keep the two the same.\n"
files = {
  "workbook/types.ts": ("format/workbook.ts", {}),
  "workbook/ids.ts": ("format/ids.ts", {}),
  "v2/root.ts": ("format/root.ts", {'"../workbook"': '"./workbook"', '"../workbook/ids"': '"./ids"'}),
  "v2/chunks.ts": ("format/chunks.ts", {'"../workbook"': '"./workbook"', '"../workbook/ids"': '"./ids"', '"../utils"': '"./random"'}),
  "v2/idRefs.ts": ("format/idRefs.ts", {'"../../../packages/sheets-formula/src/refs"': '"../formula/refs"', '"../workbook/ids"': '"./ids"'}),
  "collab/hlc.ts": ("collab/hlc.ts", {}),
  "collab/order.ts": ("collab/order.ts", {'"../workbook/ids"': '"../format/ids"'}),
  "collab/rules.ts": ("collab/rules.ts", {'"../workbook"': '"../format/workbook"', '"../workbook/ids"': '"../format/ids"', '"../workbook/types"': '"../format/workbook"', '"../v2/codec"': '"../format/codec"'}),
  "collab/layoutMerge.ts": ("collab/layoutMerge.ts", {'"../v2/bigSheet"': '"./tabLayout"', '"../v2/codec"': '"../format/codec"'}),
  "collab/docMerge.ts": ("collab/docMerge.ts", {'"../workbook"': '"../format/workbook"', '"../workbook/ids"': '"../format/ids"', '"../v2/bigSheet"': '"./tabLayout"', '"../v2/idRefs"': '"../format/idRefs"'}),
  "collab/versions.ts": ("collab/versions.ts", {'"../constants"': '"../constants"', '"../crypto"': '"../format/sheetEvent"', '"../v2/root"': '"../format/root"'}),
  "collab/sharing.ts": ("collab/sharing.ts", {'"../nostr"': '"../services/library"', '"../types"': '"../types"'}),
}
for src, (dst, subs) in files.items():
    text = open(os.path.join(APP, src)).read()
    for a, b in subs.items():
        text = text.replace(f'from {a};', f'from {b};')
    for m in re.findall(r'from "(\.[^"]+)"', text):
        target = os.path.normpath(os.path.join(SDK, os.path.dirname(dst), m))
        if not (os.path.exists(target + ".ts") or os.path.isdir(target)):
            print("UNRESOLVED", dst, m, file=sys.stderr)
    os.makedirs(os.path.join(SDK, os.path.dirname(dst)), exist_ok=True)
    open(os.path.join(SDK, dst), "w").write(HEADER.format(src=src) + text)
print("synced", len(files), "files into", SDK)
