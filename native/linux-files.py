import json
import sys
import tkinter as tk
from tkinter import filedialog, messagebox

mode = sys.argv[1]
root = tk.Tk()
root.withdraw()
try:
    folder = mode == "project"
    if not folder:
        files = messagebox.askyesnocancel("Piko", "Choose files? Select No to choose a folder.", parent=root)
        if files is None:
            print("[]")
            sys.exit(0)
        folder = not files
    if folder:
        path = filedialog.askdirectory(title="Select folder", mustexist=True, parent=root)
        selected = [path] if path else []
    elif mode == "html":
        path = filedialog.askopenfilename(title="Import copy", parent=root,
                                          filetypes=[("HTML or ZIP", "*.html *.htm *.zip")])
        selected = [path] if path else []
    else:
        selected = filedialog.askopenfilenames(title="Add files", parent=root)
    print(json.dumps(list(selected)))
finally:
    root.destroy()
