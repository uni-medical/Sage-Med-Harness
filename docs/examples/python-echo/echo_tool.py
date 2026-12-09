import argparse
import json


parser = argparse.ArgumentParser()
parser.add_argument("text")
parser.add_argument("--uppercase", action="store_true")
args = parser.parse_args()
print(json.dumps({"text": args.text.upper() if args.uppercase else args.text}))
