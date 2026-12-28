"""Use one signing identity per local demo. Only public data goes to Metro."""
import base64
import hashlib
import json
import os
from pathlib import Path

from dotenv import load_dotenv

from backend.knowledge.release import KnowledgeReleaseSigner


def configure_demo_signer(root: Path) -> KnowledgeReleaseSigner:
    load_dotenv(root / ".env")
    if not os.getenv("KB_SIGNING_PRIVATE_KEY_B64"):
        path = root / ".local" / "kb-demo-ed25519.key"
        path.parent.mkdir(exist_ok=True)
        try:
            with os.fdopen(os.open(path, os.O_WRONLY | os.O_CREAT | os.O_EXCL | getattr(os, "O_BINARY", 0), 0o600), "wb") as output:
                output.write(os.urandom(32))
        except FileExistsError:
            pass
        seed = path.read_bytes()
        if len(seed) != 32:
            raise ValueError("Invalid local demo signing key")
        os.environ["KB_SIGNING_PRIVATE_KEY_B64"] = base64.b64encode(seed).decode("ascii")
        public = KnowledgeReleaseSigner.from_env().public_key_bytes()
        os.environ["KB_SIGNING_KEY_ID"] = "ng-local-" + hashlib.sha256(public).hexdigest()[:16]
    return KnowledgeReleaseSigner.from_env()


if __name__ == "__main__":
    signer = configure_demo_signer(Path(__file__).resolve().parents[2])
    print(json.dumps({"keyId": signer.key_id, "publicKey": signer.public_key_base64()}))
