`agent-tank-0.11.0.patch` retains provider fixes ProPR still needs: Antigravity
account isolation, Claude quota parsing and partial usage recovery, OpenCode
Go usage, and provider refresh throttling.

Agent Tank 0.11.0 supplies the Grok provider and its login isolation. The patch
retains a second reported budget and fallback to a valid unified login on
xAI authentication failure. It applies during the image build and Sprites
setup and is included in both bundle content hashes. Remove the patch and
its build/hash references when the published package includes the remaining fixes.
