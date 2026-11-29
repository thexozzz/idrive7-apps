# Android w THEiPlay: adb + scrcpy (narzędzie `g21-android`)

Od THEiPlay 0.2.26. Strona główna > **Urządzenia mobilne** > **Android** (obok AirPlay).
Telefon z Androidem w trybie debugowania adb pokazuje swój ekran na ekranie auta; kursor (touchpad na pokrętle),
palec na ekranie auta i pokrętło obsługują telefon.

Statusy jak w `docs/ai/`: VERIFIED / UNVERIFIED. Wszystko poniżej, co dotyczy auta i prawdziwego telefonu, jest
**UNVERIFIED** do pierwszego testu właściciela na postoju.

## Co jest czym

| Część | Skąd | Jako kto działa |
|---|---|---|
| `g21-androidd.js` (demon, `jap-node22`) | własny kod, GPL-3.0-or-later | root: wybór użytkownika sieciowego, węzeł USB telefonu, gniazdo `/run/g21-android/ctl.sock` |
| serwer adb | program Google (platform-tools 37.0.3). **Nie ma go w repozytorium**: auto pobiera go raz z `dl.google.com` i przyjmuje tylko z sumą SHA-256 z `adb/manifest.json` | nieuprzywilejowany użytkownik narzędzia (ten z `state/internet-uids`), gniazdo `/run/g21-android/adb/adb.sock` (0600), klucze w `state/adb-home` |
| `scrcpy-server` 5.0.1 | Genymobile, Apache-2.0, plik z wydania, bez zmian | na telefonie (adb wgrywa go do `/data/local/tmp` i uruchamia; nic się nie instaluje) |
| `g21-h264ring` | własny kod + dekoder H.264 z FFmpeg 7.1.1 (LGPL), statyczny | nieuprzywilejowany użytkownik; pisze `/dev/shm/mgu-video-g21android` (plik wideo `mgu-render`) |
| `g21-scan.js` | własny kod | nieuprzywilejowany użytkownik |
| dźwięk | surowy PCM 48 kHz z telefonu (Android 11+) do strumienia `android` narzędzia `g21-audio` | — |

Demon nie mówi protokołem adb z telefonem. Rozmawia tylko z serwerem adb przez jego gniazdo („smart socket”):
lista urządzeń, `connect`, `pair`, wgranie pliku, `shell`, strumienie do `localabstract:scrcpy_…`.
Protokół scrcpy (obraz, dźwięk, sterowanie) jest w `g21-scrcpy.js`, spisany ze źródeł scrcpy 5.0.1; serwer i ten plik
muszą być z tej samej wersji.

## Łączenie telefonu

Na telefonie: Opcje programisty > **Debugowanie USB** (kabel) albo **Debugowanie bezprzewodowe** (Android 11+).

- **USB**: podłącz kabel, wybierz telefon z listy, na telefonie potwierdź „Zezwolić na debugowanie USB?”.
  Demon co 1,5 s czyta listę USB z jądra (`/sys/bus/usb/devices`); urządzeniu z interfejsem adb (klasa `ff/42/01`)
  oddaje węzeł `/dev/bus/usb/BBB/DDD` użytkownikowi adb. UNVERIFIED: czy system MGU w ogóle pokazuje telefon
  jako urządzenie USB i czy usługa BMW go nie zajmuje. Log `usb: …` wypisuje każde urządzenie, które widzi jądro.
- **Wi-Fi, stary sposób** (`adb tcpip 5555`, włączany raz przez USB): „Szukaj urządzeń” znajduje port 5555.
- **Wi-Fi, debugowanie bezprzewodowe**: na telefonie „Sparuj urządzenie za pomocą kodu parowania”, w aucie
  „Paruj kodem” (adres:port parowania i 6 cyfr). Port połączenia jest za każdym razem inny; szukanie go znajduje
  (mDNS), a gdy nie znajdzie: „Dodaj ręcznie” z adresem i portem z ekranu telefonu.
- **Dodaj ręcznie**: `adres:port` (sam adres = port 5555). Nie wymaga szukania.

Telefon, który raz się połączył, jest zapisany (`state/devices.json`: numer seryjny, nazwa, ostatni adres) i przy
następnym szukaniu łączy się sam. „Ustawienia > Usuń: …” go zapomina.

### Szukanie (`g21-scan.js`)

Tylko interfejsy, na których może być telefon: nazwy zaczynające się od `wlan`, `wl`, `usb`, `rndis`, `ncm`.
Sieci auta (`socnet0`, `vlan*`) nie są dotykane. Pytani są: brama (telefon-hotspot jest bramą), sąsiedzi z
`/proc/net/arp` i pozostałe adresy sieci, najwyżej /24. Pytania: mDNS wysłane wprost na adres (z własnego portu,
więc odpowiedź wraca jako odpowiedź na nasz pakiet) o `_adb-tls-connect`, `_adb-tls-pairing`, `_adb`; oraz TCP 5555.
Zapora auta nie jest zmieniana. Własne szukanie adb jest wyłączone (`ADB_MDNS=0`), bo pytałoby na wszystkich
interfejsach jednostki. UNVERIFIED: czy odpowiedzi mDNS przechodzą przez fabryczny filtr wejściowy na `wlan0`.

## Widok telefonu

Obraz w kształcie telefonu na środku części ekranu aplikacji (1796×580), pod nim pasek: głośność −/+, Wstecz, Home,
Ostatnie aplikacje, zasilanie, obrót, powiadomienia, klawiatura THEiPlay, wyjście, „Ekrany” (zegary/HUD jak dla strony).
Kliknięcie kursora i dotyk to palec na ekranie telefonu (współrzędne w pikselach obrazu telefonu); dwa palce na
touchpadzie i obrót pokrętła przewijają; pokrętło w lewo to „Wstecz”. Tekst z klawiatury: znaki ASCII jako klawisze,
pozostałe (ą, ł, emoji) przez schowek telefonu.

Ustawienia (`state/settings.json`): rozdzielczość 800/1024/1280/1600 px (dłuższy bok, domyślnie 1024), klatki
20/30/60, 2/4/8 Mb/s, dźwięk, wygaszenie ekranu telefonu, tryb „osobny ekran” (`new_display`, próba).
Obraz dekoduje procesor (jak AirPlay); dekoder, który nie nadąża, pomija obrazy do następnego pełnego i prosi telefon
o pełny obraz.

Aplikacje z ochroną treści (bankowe, część serwisów wideo) pokazują czarny ekran. Tak ma być; nie jest to obchodzone.

## Logi

`/var/opt/g21-android/log/androidd.log` (wysyłany na serwer logów przez `g21-browser` 0.1.67 jako `androidd.log`).
Co w nim szukać po pierwszym teście:

- `adb: installed …` / `adb: ready` — adb pobrany i działa,
- `usb: 1-… "…" interfaces … (adb)` i `usb: /dev/bus/usb/… handed to uid …` — telefon widziany na USB,
- `scan (…): wlan0 … gw …: connect …` — co znalazło szukanie,
- `device: … is "…", Android …` — telefon autoryzowany,
- `session: …`, `picture: 472x1024, first after … ms`, `picture: 29.8 a second, … ms` — obraz i jego koszt,
- `sound: G21 Audio stream …` albo `sound: the phone sends none`.

Kod parowania nie jest zapisywany w logu.

## Sprawdzone na stanowisku (2026-11-29/30)

- VERIFIED: prawdziwy adb Google 37.0.3 uruchomiony przez demona jako root z osobnym użytkownikiem: pobranie z
  Google, suma SHA-256, serwer na gnieździe unix, klucze, `host:connect` (WSL, Ubuntu 20.04).
- VERIFIED: `g21-h264ring` dekoduje wygenerowany strumień H.264 zgodnie co do bajta; nowy rozmiar = nowy plik.
- VERIFIED: cała sesja na udawanym serwerze adb i udawanym telefonie (`tools/test_android.js`).
- UNVERIFIED: prawdziwy telefon; USB i Wi-Fi w aucie; wydajność dekodowania na jednostce; dźwięk; tryb „osobny ekran”.

## Budowanie dekodera

`sh native/g21-android/build-h264ring.sh` (gcc, make, nasm, curl, xz): pobiera FFmpeg 7.1.1 (suma w skrypcie), buduje
sam dekoder H.264 i linkuje statycznie.
