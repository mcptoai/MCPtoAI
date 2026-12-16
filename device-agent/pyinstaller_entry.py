from mcptoai_agent.packaged_warnings import configure_packaged_warnings
from mcptoai_agent.background_errors import run_background_entry, is_background_executable
import sys

def entry():
    configure_packaged_warnings()
    from mcptoai_agent.__main__ import main
    main()

if __name__ == '__main__':
    if is_background_executable(sys.executable):
        run_background_entry(entry)
    else:
        entry()
