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

## Bezpečnosť

- Kód stola má 6 písmen (vyše 100 miliónov možností) a server obmedzuje skúšanie neexistujúcich stolov, počet požiadaviek aj spojení z jednej adresy.
- Zapisovať sa dá len cez JSON z tej istej stránky, cudzia stránka nemôže zapisovať ani sa pripojiť k hovoru.
- K hovoru sa pripojí iba hráč, ktorý sedí pri stole.
- Hlavičky CSP, X-Frame-Options, Referrer-Policy a Permissions-Policy (mikrofón len pre túto stránku).
- Kontajner beží ako bežný používateľ, iba na čítanie, bez oprávnení, s limitom pamäte a procesov.
- Kto pozná kód stola, vidí technicky aj karty ostatných (napr. cez nástroje prehliadača). Pre hru v rodine to stačí; na prístup len pre vybraných ľudí zapni Cloudflare Access.

## Prihlásenie cez Google a štatistika (nepovinné)

1. V [Google Cloud Console](https://console.cloud.google.com/) vytvor projekt.
2. **APIs & Services → OAuth consent screen**: typ External, názov aplikácie Žolík, rozsahy stačia základné (openid, profile). Potom ju zverejni (Publish app), inak sa môžu prihlásiť len pridaní testovací používatelia.
3. **APIs & Services → Credentials → Create credentials → OAuth client ID**: typ Web application,
   Authorized redirect URI: `https://TVOJA-DOMENA/api/auth/callback`.
4. Vedľa docker-compose súboru vytvor súbor `.env` (podľa `.env.example`) s hodnotami PUBLIC_URL, GOOGLE_CLIENT_ID a GOOGLE_CLIENT_SECRET.
5. `docker compose -f docker-compose.ghcr.yml up -d`

Bez týchto hodnôt hra funguje ako doteraz, len bez prihlásenia. Body: výhra v kole 2, druhé miesto 1, ostatní 0. Rátajú sa iba online kolá s aspoň dvoma hráčmi.
