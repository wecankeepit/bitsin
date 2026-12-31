# A voice server of your own

bitsin can train a voice from recordings, read articles with it, and light up each word as it is heard. That
runs on graphics processors at [Modal](https://modal.com), in an account of yours, which Modal bills by the
second. It costs nothing while nobody uses it. Every reader can bring one; nobody can use another's.

1. Make an account at modal.com, then on your computer: `pip install modal && modal setup`
2. Make up a long secret and give it to Modal (keep it for step 4):

   ```bash
   modal secret create bitsin-tts-secret BITSIN_SYNTH_SECRET=$(openssl rand -hex 32 | tee /dev/tty)
   ```

3. Put up the parts you want, from this repository's folder. Each prints an address that ends in `.modal.run`:

   ```bash
   modal deploy tier3/align_modal.py              # lights up each word, for any recorded voice
   modal deploy tier3/train_modal.py              # trains voices
   modal deploy tier3/serve_modal.py              # reads with voices trained on dots.tts
   modal deploy tier3/serve_chatterbox_modal.py   # reads with voices trained on Chatterbox
   ```

4. In bitsin's Settings, under "My Voices", paste the addresses and the secret.

Training one voice takes one to three hours of graphics processor time. `modal app stop <name>` takes a part down.
