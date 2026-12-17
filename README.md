# Žolík na vlastnom serveri

Kontajner obsahuje hru (public/index.html) a malý server v Node.js bez ďalších balíčkov.
Server ukladá online stoly do /data/stoly.json. Stoly, pri ktorých sa 7 dní nehralo, sa zmažú.

## Spustenie

Sieť `cf-proxy` už musí existovať (`docker network ls`).

    docker compose up -d --build

Kontajner sa pripája iba na sieť `cf-proxy` a nemá zverejnený žiadny port.
V Cloudflare tunneli (cloudflared v tej istej sieti) nastav pre hostname službu:

    http://zolik:8080

## Aktualizácia hry

Nahraď súbor public/index.html a spusti znova `docker compose up -d --build`.

## Poznámky

- Online stôl tu funguje bez účtu na claude.ai. Kto pozná adresu, môže založiť stôl alebo sa pripojiť cez kód.
  Ak chceš prístup obmedziť, zapni pre túto adresu Cloudflare Access.
- Hra proti počítaču beží celá v prehliadači.
- Hlasový hovor: zvuk ide cez tento server (WebSocket cez Cloudflare tunel), netreba otvárať ďalšie porty.
  Prehliadač potrebuje HTTPS kvôli mikrofónu. Na hráča je to asi 16 kB/s v každom smere.
