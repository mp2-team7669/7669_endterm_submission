PAWS __VERSION__ (test build, Linux 64-bit: Ubuntu, Debian, Linux Mint, Pop!_OS)

To install PAWS
  1. Unzip this folder (you've probably done that already).
  2. Open "Install PAWS.sh":
       - in the Files app: right-click it, then "Run as a Program", or
       - in a terminal, in this folder:  ./"Install PAWS.sh"
     It first checks that your download is complete and unchanged, then asks for your password and installs PAWS.
     If the check fails it says so: download PAWS again.
     (Or install the .deb yourself:  sudo apt install ./__DEB__)
  3. Open PAWS from your applications menu, like any other app: search for PAWS. You can pin it to your dock.

First time in PAWS
  - Set a device password and create a wallet. PAWS runs on the Sepolia test network: get free test ETH from a
    Sepolia faucet.
  - Your own API keys (optional), in Settings -> AI fallback: a NEAR AI key, an OpenRouter key, and a web search key
    (Tavily, Exa or Firecrawl). They are saved encrypted in your PAWS profile, never in this download.
  - Dev tools are on in this test build: Settings -> Dev tools, and right-click -> Inspect Element.

Test invoices
  The test-invoices folder has sample PDF invoices to try the Attach button in chat. Some are deliberately broken or
  hostile (hidden instructions, scripts, a disguised program, a seed phrase): PAWS should refuse or flag those.
  expected.json says what PAWS should do with each one.

Not in this build: voice input and local AI models.

To remove PAWS:  sudo apt remove paws
