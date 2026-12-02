# קישורים קצרים – ib-fix.com/wiki

התיקייה הזו נפרסת ל־`https://ib-fix.com/wiki/` (ורק לשם), ובנוסף מתמזגת רשומה אחת לקובץ `https://ib-fix.com/.well-known/assetlinks.json`.

| כתובת | לאן |
|---|---|
| `ib-fix.com/wiki` מ־Android | קובץ ה־APK של ה־Release האחרון (דרך GitHub API, מטמון של שעה) |
| `ib-fix.com/wiki` מ־Windows | קובץ ה־exe של ה־Release האחרון (אותו מטמון) |
| `ib-fix.com/wiki` מ־Linux | `…/merotz-wiki/download/#linux` (בחירה בין deb ל־AppImage) |
| `ib-fix.com/wiki` מ־iPhone / iPad / Mac / כל השאר | המשחק בדפדפן |
| `ib-fix.com/wiki/1234` | `…/merotz-wiki/?room=1234` – ואם האפליקציה מותקנת באנדרואיד, החדר נפתח ישר בה |
| `ib-fix.com/wiki/כל-דבר-אחר` | דף הבית של המשחק |

כל ההפניות הן 302 עם כותרות no-cache. כשל ב־GitHub API ← דף ההורדה (וכשל נשמר 5 דקות כדי לא להציף את ה־API).

## מבנה
- `wiki/index.php` – כל הלוגיקה. `wiki/.htaccess` – מעביר כל נתיב בתוך `/wiki` ל־`index.php` (ולא נוגע בשום דבר מחוץ לתיקייה). `wiki/cache/` – מטמון, חסום לגישה מהרשת.
- `well-known/assetlinks.json` – הרשומה של האפליקציה (`com.ibfix.merotzwiki` + טביעת מפתח החתימה). תהליך השחרור בודק שה־APK חתום בדיוק במפתח הזה.
- `tests/` – לבדיקות בלבד (לא נפרס): router ל־`php -S` שעושה מה שה־.htaccess עושה, ו־GitHub API מזויף. הבדיקות: `node --test tests/unit/ibfix.test.mjs`.

## פריסה
התהליך `.github/workflows/ibfix.yml` (באותה שיטה של ib-fix.com/father ו־/loop – FTPS) רץ בכל push ל־main שמשנה את התיקייה, או ידנית. הוא:
1. מריץ את הבדיקות.
2. מעלה את `wiki/` ל־`public_html/wiki/` (בלי מחיקות מחוץ לתיקייה).
3. מוריד את `assetlinks.json` הקיים (אם יש), מוסיף את הרשומה שלנו בלי לגעת באחרות, ומעלה בחזרה. קובץ קיים שאינו JSON תקין – לא נדרס.
4. בודק את ההפניות מהאתר האמיתי, את ה־App Link (כולל Google Digital Asset Links), ושהסטטוס של `/`, `/father/` ו־`/loop/` לא השתנה.
5. מפעיל מחדש את בניית האתר – והאתר עובר אוטומטית לשתף קישורי `ib-fix.com/wiki` (הבנייה בודקת ש־`ib-fix.com/wiki/1234` באמת מפנה לחדר).

**מה צריך כדי שזה יעבוד:** חשבון FTP ב־cPanel שהתיקייה שלו היא `public_html`, ושלושה סודות בריפו (Settings ← Secrets and variables ← Actions):
`IBFIX_FTP_USERNAME`, `IBFIX_FTP_PASSWORD`, ואופציונלית `IBFIX_FTP_SERVER` (ברירת מחדל: `server252.web-hosting.com`). אחר כך: Actions ← "Deploy short links (ib-fix.com/wiki)" ← Run workflow.
