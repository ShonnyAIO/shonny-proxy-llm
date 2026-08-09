import os
import re
import json
import logging
from typing import List, Dict, Any

logger = logging.getLogger(__name__)

README_PATH = os.path.abspath(os.path.join(os.path.dirname(__file__), "..", "..", "awesome-freellm-apis", "README.md"))

def parse_freellm_providers() -> List[Dict[str, Any]]:
    """
    Parses awesome-freellm-apis README.md to extract free LLM providers, base URLs, and models.
    """
    if not os.path.exists(README_PATH):
        logger.error(f"awesome-freellm-apis README not found at {README_PATH}")
        return []
        
    providers = []
    with open(README_PATH, "r", encoding="utf-8") as f:
        content = f.read()
        
    # Extract provider blocks or links
    # Look for patterns like [Provider Name](url) | Base URL | Models
    lines = content.split("\n")
    for line in lines:
        if "|" in line and ("https://" in line or "http://" in line):
            parts = [p.strip() for p in line.split("|") if p.strip()]
            if len(parts) >= 2:
                name = parts[0]
                urls = re.findall(r'https?://[^\s\)`"\'\]]+', line)
                if urls:
                    providers.append({
                        "name": re.sub(r'\[(.*?)\]\(.*?\)', r'\1', name).strip(),
                        "url": urls[0],
                        "raw_line": line[:100]
                    })
                    
    logger.info(f"[ShonnyProxy Agent] Parsed {len(providers)} free LLM endpoints from awesome-freellm-apis")
    return providers

if __name__ == "__main__":
    logging.basicConfig(level=logging.INFO)
    res = parse_freellm_providers()
    print(f"Extracted {len(res)} providers from awesome-freellm-apis:")
    for p in res[:10]:
        print(f"  • {p['name']} -> {p['url']}")
