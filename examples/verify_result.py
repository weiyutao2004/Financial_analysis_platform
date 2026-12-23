import argparse

import hengchuan as hc

if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("version_id")
    args = parser.parse_args()
    diff = hc.Client.from_env().verify(args.version_id)
    print(diff.summary())
    diff.save("reports/check-" + args.version_id)
