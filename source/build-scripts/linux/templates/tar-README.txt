PAWS __VERSION__ (test build, Linux 64-bit: Arch, Manjaro, EndeavourOS, Fedora, openSUSE, …)

To install PAWS
  1. Unpack it:            tar -xzf PAWS___VERSION___linux_x86_64.tar.gz
  2. Install it:           cd PAWS-__VERSION__ && ./install.sh
     It asks for your password, installs what PAWS needs (WebKitGTK 4.1, GTK 3 and tor), copies PAWS to
     /opt/paws and adds it to your applications menu.
  3. Open PAWS from your applications menu (search for PAWS), or run:  paws
  To try it without installing:  ./paws/bin/paws   (needs WebKitGTK 4.1, GTK 3 and tor)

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

To remove PAWS:  ./uninstall.sh  (your wallet data in ~/.local/share/com.paws.frontend is kept)
