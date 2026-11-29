# כללי עבודה – מרוץ ויקי

כללים קבועים לכל סשן. הם גוברים על הרגלי ברירת מחדל.

## המתנה ו-CI
- לכל לולאת המתנה (CI, שחרור, פריסה, `version.json`) יש **timeout של 40 דקות**. כשהוא נגמר – לא ממשיכים לחכות בעיוורון: בודקים ב-GitHub Actions מה קרה (איזה job/step רץ, נכשל או תקוע) ומחליטים לפי זה.
- סבב בדיקות מלא ב-CI לוקח כ-25 דקות (Playwright בשני גדלים + ריצת משתמש קוף).
- push שמשנה רק קובצי `.md` לא מריץ בדיקות ולא פורס את האתר (`paths-ignore`). לכן קוד ומסמכים נדחפים בנפרד כשרוצים להימנע מסבב מיותר.

## שחרור
- משחררים **רק אחרי שה-merge ל-main נדחף בפועל**: לפני הפעלת "Release apps" (workflow_dispatch עם `tag=vX.Y.Z`) מוודאים ש-`git ls-remote origin refs/heads/main` מצביע על ה-commit הנכון, ושגרסת `package.json` היא הגרסה שמשחררים.
- לא מזיזים ולא מוחקים תגים קיימים. התג `v1.0.3` נשאר כמו שהוא (הוחלט).
- אחרי שחרור מוודאים: ה-Release כולל APK, exe, deb ו-AppImage, ו-`version.json` באתר החי מציג את הגרסה החדשה גם ב-`shell`.

## Supabase – אסור לגעת
- **אסור לגעת בפרויקט Supabase האמיתי** (משותף עם אפליקציה אחרת, super-ramla-lod): לא טבלאות, לא מדיניות, לא נתונים, לא Storage, לא פונקציות. כל תקשורת בין שחקנים עוברת בערוץ ה-Realtime Broadcast הקיים של החדר.

## בדיקות
- בדיקות רצות **רק מול ה-mocks**: ויקיפדיה (`tests/mocks/wiki-mock.js` + `tests/fixtures/`) ו-Supabase Realtime (`tests/mocks/supabase-mock.js`). כל host חיצוני חסום בבדיקות. החריג היחיד: הבדיקה החיה `tests/live/` (רק עם `LIVE_WIKI=1`).
- **כל שינוי קוד מגיע עם בדיקה**; תיקון באג – עם בדיקה שנכשלת על הקוד הישן ועוברת על החדש.
- הרצה מקומית: `npm run test:unit`, `PW_CHROMIUM=/opt/pw-browsers/chromium npx playwright test`, ומשתמש קוף: `MONKEY=1 MONKEY_SEEDS=<n> npx playwright test tests/monkey.spec.js --project=mobile`.

## שפה
- דוחות (`qa/REPORT.md`) ו-`STATUS.md` נכתבים **בעברית**.
