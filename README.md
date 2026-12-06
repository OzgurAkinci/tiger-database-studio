# TUKAKA Database Studio

PostgreSQL, MySQL, MariaDB, SQLite, SQL Server, Oracle, IBM i (AS400) ve ClickHouse için masaüstü
veritabanı istemcisi (macOS ve Windows).

| Klasör | İçerik |
|---|---|
| `apps/web` | Arayüz (React, Vite, Tailwind, CodeMirror) |
| `apps/local-service` | Yerel API servisi (NestJS); bağlantılar, sorgular, geçmiş |
| `apps/desktop` | Electron kabuğu ve paketleme |
| `apps/local-service/java` | IBM i ve JDBC sürücüleri için Java köprüsü |
| `vendor/` | Projeye gömülü Java 21 çalışma ortamı (`vendor/jre`) ve jt400 (`vendor/java`) |
| `packages/contracts` | Arayüz ile servis arasında paylaşılan tipler |

## Özellikler

- **Bağlantılar:** SSL modları, SSH tüneli (şifre ya da özel anahtar; sunucu anahtarı ilk
  bağlantıda sabitlenir), şifreler sistem anahtar zincirinde. SQLite için dosya seçici.
  Ortam etiketi (Development / Test / Staging / Production): sekmeler, bağlantı ağacı ve durum
  çubuğu ortamın rengini alır; Production'da riskli ifade onayı ayardan bağımsız her zaman sorulur.
  **Salt okunur bağlantı:** yalnızca SELECT, WITH, VALUES, SHOW, DESCRIBE, EXPLAIN ve atamasız PRAGMA
  çalışır; INSERT/UPDATE/DELETE/MERGE (CTE ya da `EXPLAIN ANALYZE` içinde olsa da), `SELECT … INTO`,
  `FOR UPDATE`, DDL ve prosedür çağrıları local service tarafından reddedilir, Data Viewer'da düzenleme
  kapanır. SELECT içinden çağrılan yan etkili fonksiyonlar (ör. `nextval`) metinden anlaşılamaz.
- **SQL editörü:** sekmeler, bağlantıya göre sözdizimi, bağlama duyarlı otomatik tamamlama (`şema.` → tablolar, `alias.` → kolonlar,
  SELECT/WHERE/ON içinde FROM tablolarının kolonları, CTE ve alt sorgu kolonları, INSERT kolon
  listesi; gerektiğinde lehçeye uygun tırnaklama),
  ⌘/Ctrl+Enter (seçim ya da tümü), ⌘/Ctrl+Shift+Enter ile EXPLAIN, iptal, satır limiti,
  geçmiş ve kayıtlı sorgular, CSV/JSON dışa aktarma. ⌘/Ctrl+tık bir tablo adını (ya da
  `FROM musteri m` içindeki `m` gibi takma adını) gezgindeki gibi Data / Structure / DDL
  sekmesinde açar; şema yazılmamışsa sekmenin varsayılan şemasında aranır.
- **Ayarlar:** tema; arayüz, sorgu editörü, sonuç tablosu ve kod/DDL blokları için ayrı font
  (kurulu herhangi bir font ya da uygulamaya eklenen TTF/OTF/WOFF/WOFF2 dosyaları — dosyalar
  uygulamada saklanır, bilgisayara kurulu olmaları gerekmez) ve boyut; editörde satır yüksekliği,
  sekme genişliği, satır kaydırma, satır numaraları, bağlaçlar ve yazarken otomatik tamamlama;
  sonuçlarda satır yoğunluğu ve NULL gösterimi; SQL biçimlendirme (Shift+Alt+F) için anahtar
  kelime/fonksiyon/veri tipi harf büyüklüğü, hizalı düzen, AND/OR konumu, satır genişliği ve canlı
  önizleme; WHERE'siz UPDATE/DELETE, DROP, TRUNCATE ve ALTER … DROP öncesi onay.
- **Etkilenecek satır önizlemesi:** UPDATE/DELETE çalışmadan önce (varsayılan: yalnızca Production
  bağlantılarda; Settings → Execution'da Never/Always seçilebilir) etkilenecek satırlar
  `SELECT COUNT(*)` ile sayılıp onay penceresinde gösterilir. JOIN/FROM'lu güncelleme, LIMIT ya da
  TOP içeren ifadelerde sayı gösterilmez; sayım sorguları geçmişe yazılmaz.
- **Sonuç tablosu:** fareyle sürükleyerek ya da Shift+ok tuşlarıyla hücre aralığı seçimi, Ctrl+A,
  Ctrl+C (sekmeyle ayrılmış, Excel'e yapıştırılabilir; Ctrl+Shift+C başlıklarla). Seçim özeti:
  hücre, dolu, farklı değer sayısı; sayısal hücrelerde toplam, ortalama, min ve max. Değer paneli
  (çift tık ya da Enter; Data Viewer'da çift tık/Enter/F2 düzenler, panel "Value" düğmesiyle açılır):
  JSON ve XML girintili, uzun metin satır kaydırmalı, ikili veri hex dökümüyle (PNG/JPEG/GIF/BMP/WEBP
  resimler önizlenir). İkili veriler tabloda ve dışa aktarmada `0x…` olarak gösterilir.
  Sorgu sonuçlarında üstteki kutuyla (Ctrl+F) gelen satırlar içinde, sorgu yeniden çalışmadan
  arama/filtre (tüm kolonlarda ya da seçilen kolonda, eşleşmeler vurgulanır). Sağ tık menüsü:
  seçimi ya da seçili satırların tamamını CSV, JSON, Markdown tablosu veya SQL INSERT ifadeleri
  olarak kopyalama, "bu değere göre filtrele". Kolonlar başlık kenarından sürüklenerek
  genişletilip daraltılır (çift tık içeriğe göre sıfırlar). Dışa aktarma: CSV, Excel (.xlsx),
  JSON, SQL INSERT, Markdown.
- **Yerleşim:** Database Explorer'ın genişliği ve sorgu sekmesinde editör/sonuç ayrımı sürüklenerek
  değiştirilir (çift tık varsayılana döner); boyutlar cihazda saklanır.
- **SQL dosyaları:** File → Open SQL File… (Ctrl+O) dosyayı açar: etkin sekme boşsa ona, değilse
  yeni bir sekmeye (sekme adı dosya adı olur); Save SQL to File… (Ctrl+Shift+S) kaydeder. Pencereye
  bırakılan dosya yeni sekmede açılır; editörün üstüne bırakılan dosya bırakılan yere eklenir (editör
  boşsa içeriğin tamamı olur ve sekme dosyanın adını alır). Editörde sağ tık → "Insert SQL File…"
  dosyayı imlecin olduğu yere ekler. Kodlama kendiliğinden bulunur (UTF-8, BOM'lu UTF-8, UTF-16
  LE/BE, Türkçe Windows-1254); UTF-8 dışı kodlamalar bildirilir. En fazla 20 MB; ikili dosyalar
  reddedilir. Ekleme tek Ctrl+Z ile geri alınır.
- **Seçili SQL'i çalıştırma:** editörde seçim varsa Run düğmesi ("Run Selection") ve Explain yalnızca
  seçimi çalıştırır.
- **Parametreli sorgular:** `:ad` ya da `?` içeren sorgular çalıştırılırken değerler bir pencerede
  sorulur (Auto / Text / Number / NULL / SQL ifadesi); son girilenler hatırlanır. Değerler SQL'e
  literal olarak yerleştirilir. Metin, yorum ve tırnaklı adlardaki, `::` dönüşümlerindeki ve
  prosedür/tetikleyici gövdelerindeki işaretler parametre sayılmaz; PostgreSQL'de `?` (JSON
  operatörü) kullanılmaz. Ayarlar → Execution'dan kapatılabilir.
- **Hata konumu:** veritabanı hatanın yerini bildirirse (PostgreSQL konum, Oracle offset, SQL Server
  ve MySQL satır, SQLite "near" metni) editörde altı çizilir; Messages'taki düğme oraya götürür.
- **Snippet'ler:** tetikleyici + Tab (ya da öneri listesi), ör. `sel` → `SELECT * FROM `. Hazır
  snippet'ler düzenlenebilir, yenileri Ayarlar → Snippets'tan eklenir; `${ad}` alanları Tab ile
  doldurulur.
- **Kısayollar:** Ayarlar → Shortcuts'ta çalıştırma, EXPLAIN, biçimlendirme, kaydetme, sekme ve
  pencere komutları ile sonuçta arama için tuşlar değiştirilir ya da kaldırılır; çakışmalar uyarılır.
- **Manuel transaction:** sorgu sekmesinde Auto / Manual geçişi. Manual modda sorgular sekmeye
  ayrılmış, auto-commit'i kapalı bir bağlantıda çalışır; değişiklikler Commit'e basılana kadar diğer
  oturumlara görünmez, Rollback geri alır. Bekleyen değişiklik sayısı araç çubuğunda, durum
  çubuğunda ve sekmede (TX) görünür. Bekleyen değişiklik varken sekme kapatma, bağlantı değiştirme
  ya da auto-commit'e geçme Commit / Roll back sorusu açar; uygulama kapatılırken de uyarılır.
  60 dakika kullanılmayan, bağlantısı düzenlenen ya da servis kapanırken açık kalan transaction
  geri alınır. Yeni sekmelerin varsayılanı Ayarlar → Execution'dan seçilir (Auto-commit /
  production bağlantılarda Manual / her zaman Manual). ClickHouse desteklemez. Notlar: MySQL ve
  Oracle'da DDL (CREATE/ALTER/DROP) transaction'ı kendiliğinden commit eder; SQLite commit edilene
  kadar yazma kilidini tutar; IBM i'de günlüğe alınmamış (journal) dosyalar transaction içinde
  değiştirilemez (SQL7008).
- **Data Viewer:** sayfalama, sıralama, filtreler; satır ekleme/düzenleme/silme. Değişiklikler
  SQL önizlemesiyle onaylanır ve tek transaction içinde uygulanır; birincil anahtarla
  güncellenen/silinen her satır tam olarak 1 satırı etkilemelidir, aksi halde hepsi geri alınır.
- **Yapı:** kolonlar, indeksler, yabancı anahtarlar, DDL; fonksiyon/prosedür tanımları;
  tablo tasarımcısı (CREATE/ALTER SQL'i incelemek için editörde açılır, otomatik çalışmaz).
- **DDL görüntüleme:** DDL sekmesi editörle aynı renklendirme, satır numarası, katlama ve Ctrl+F
  araması sunar; "Format" SQL biçimlendirme ayarlarıyla düzenler (tek satır gelen SQLite DDL'i gibi).
  Gezginde tabloya sağ tık: Open Data / Show Structure / Show DDL / Copy DDL / Copy Name.
  PostgreSQL DDL'i tablo ve kolon açıklamalarını (`COMMENT ON`) da içerir.
- **Şema karşılaştırma:** View → Compare Schemas ya da gezginde şema satırındaki ⇄ düğmesi. Kaynak
  ve hedef (farklı bağlantılar, hatta farklı veritabanı türleri olabilir) seçilip karşılaştırılır:
  farklı / hedefte eksik / yalnızca hedefte olan / aynı tablolar; kolon (tip, NULL, PK), indeks ve
  yabancı anahtar farkları. "Sync script" hedefi kaynağa benzetecek SQL'i hedef bağlantıda yeni bir
  sorgu sekmesinde açar (çalıştırmaz); DROP içeren satırlar yorum olarak gelir. Farklı türler
  arasında kolon tipleri varsayılan olarak yok sayılır. 300'den fazla tablolu şemalarda indeksler
  karşılaştırılmaz; kolon varsayılan değerleri, view tanımları ve trigger'lar kapsam dışıdır.
- **Çoklu sonuç:** Birden fazla ifade içeren betikte satır döndüren her ifade Results altında ayrı
  bir sekmede (Result 1, Result 2…) gösterilir; arama, kopyalama ve dışa aktarma seçili sonuca
  uygulanır. Messages her ifadenin döndürdüğü/etkilediği satır sayısını listeler. SQL Server'da
  yalnızca satır döndüren sonuç kümeleri ayrı listelenir.
- **İfade ifade çalıştırma:** Birden fazla ifade içeren betik tek bağlantıda ifade ifade çalışır;
  her ifade editörün kenar çubuğunda işaretlenir (✓ başarılı, ✕ hata, ▸ çalışıyor, ↺ değişiklik
  kayboldu). İşarete gelince sonuç, tıklayınca ifade seçilir; ifade düzenlenince işareti kalkar.
  İfadeler istemcide lehçeye göre bölünür: `BEGIN … END` / `$$` gövdeleri, MySQL `DELIMITER`,
  SQL Server `GO` ve Oracle `/` satırları desteklenir. Hata olunca durulur ya da devam edilir
  (Settings → "When a statement in a script fails"). Auto commit modunda başarılı ifadeler kalıcı
  olur; PostgreSQL ve SQLite'ta ardışık INSERT/UPDATE/DELETE'ler savepoint içinde gruplanarak
  gönderilir (grup hata verirse geri alınıp tek tek çalıştırılır), böylece büyük veri dosyaları da
  hızlı yüklenir. Betik kendi transaction'ını yönetiyorsa (BEGIN/COMMIT) tek parça çalışır. Cancel,
  iptal desteklemeyen SQLite'ta da betiği sonraki ifadeden önce durdurur.
- **Bağlantı ve kilit politikası:** her bağlantı profili için en fazla 5 bağlantı açılır, boştakiler
  60 sn sonra kapanır (IBM i / JDBC köprüsü dahil). Manual transaction sekmeleri ve çalışan betikler
  bunlardan en fazla 3'ünü ayırabilir; kalanı gezinti, otomatik tamamlama ve Data Viewer'a kalır
  (fazlası açıklayıcı bir hatayla reddedilir). Bağlantılar doluysa istek en fazla 15 sn bekler,
  sonra "bağlantılar meşgul" hatası verir. Cancel ayrı, kısa ömürlü bir bağlantıdan gönderilir, havuz
  dolu olsa da çalışır. Manual transaction'da henüz değişiklik yokken yalnızca okuma yapan
  sorgulardan sonra transaction kapatılıp yenisi açılır: SELECT'in tuttuğu kilitler (PostgreSQL
  tablo kilidi, MySQL metadata kilidi, SQLite okuma kilidi) başkalarının ALTER TABLE ya da yazma
  işlemini bekletmez. Kullanıcı `SAVEPOINT`, `BEGIN` ya da `SET TRANSACTION` kullandıysa ve
  `FOR UPDATE` / `FOR SHARE` gibi kilitleyen okumalarda transaction korunur. Data Viewer
  değişiklikleri kilitli bir satırı en fazla 10 sn bekler (Oracle'da çağrı 60 sn ile sınırlı), sonra
  geri alınır.
- **Activity Monitor:** gezginde bağlantıya sağ tık → Activity Monitor (ya da View → Activity
  Monitor). Veritabanındaki oturumları, çalışan sorguları, süreleri, açık transaction'ların yaşını ve
  kilit beklemelerini gösterir; kim kimi bekletiyor ("blocks 2", "waits for 2288") ve zincirin başındaki
  oturum kırmızıyla işaretlenir. 2/5/10/30 sn'de bir yenilenir (sekme görünürken). Bir oturum seçilince
  tam SQL'i, "Open in Editor", "Cancel Query" (oturum bağlı kalır) ve "Terminate Session" (bağlantı
  kapanır, transaction geri alınır) çıkar; ikisi de onay ister, salt okunur bağlantılarda kapalıdır,
  yapılan işlemler servis günlüğüne yazılır. İzleyici ayrı, tek bağlantılık bir havuz kullanır: uygulamanın
  bağlantıları dolu olsa da çalışır. Desteklenenler ve gereken yetkiler: PostgreSQL (`pg_stat_activity`;
  başka kullanıcıların sorgu metni için superuser ya da `pg_read_all_stats`, sonlandırmak için aynı rol ya
  da `pg_signal_backend`), MySQL / MariaDB (`PROCESSLIST`, `INNODB_TRX`, kilitler için `sys` şeması;
  tüm oturumlar için PROCESS yetkisi), SQL Server (`VIEW SERVER STATE`; sorgu iptali yoktur, KILL ile
  oturum sonlandırılır), Oracle (`V$SESSION`, `V$SQL`, `V$TRANSACTION` okuma; iptal/sonlandırma için
  ALTER SYSTEM; sorgu iptali 18c+), ClickHouse (yalnızca çalışan sorgular ve iptal). SQLite ve IBM i
  desteklenmez.
- **Yabancı anahtarla gezinme:** Data Viewer'da yabancı anahtar hücrelerinde küçük bir bağlantı
  simgesi çıkar; simgeye (ya da Ctrl/⌘ + tık) tıklayınca bağlı kayıt, filtreli yeni bir sekmede açılır
  (ör. `customers · id = 2`). Satıra sağ tık → "Referencing Rows" bu satıra bağlı kayıtları (ör. müşterinin
  siparişleri), "Referenced Rows" satırın işaret ettiği kayıtları listeler. Bileşik anahtarlar desteklenir;
  değeri NULL olan anahtarlarda bağlantı gösterilmez. Aynı filtreyle açık sekme varsa ona geçilir.
- **CSV / Excel'den içe aktarma:** Data Viewer'da "Import…" (düzenlenebilir tablolarda). CSV, TSV ve
  Excel (.xlsx, sayfa seçilerek) okunur; ayraç, kodlama (UTF-8, UTF-16, Windows-1254) ve ondalık virgül
  kendiliğinden bulunur. Kolonlar adla eşlenir (büyük/küçük harf, boşluk ve Türkçe harf farkı gözetmeden),
  elle değiştirilebilir; zorunlu kolon eşlenmeden yükleme başlamaz. Önizleme değerleri hedef tipe çevrilmiş
  halde gösterir ve tipe uymayanları (ör. sayı kolonunda "abc") önceden işaretler. Satırlar 2.000'lik
  parçalar halinde çok satırlı, parametreli INSERT'lerle gönderilir. "All or nothing" seçiliyse tüm
  yükleme tek transaction'dır; hata ya da iptalde hiçbir satır kalmaz. "Commit every batch" her parçayı
  ayrı commit eder (ClickHouse'ta tek seçenek). En fazla 200 MB dosya; eski .xls desteklenmez.
- **Büyük dışa aktarma:** Data Viewer'da dışa aktarma menüsü → "Export entire table…", sorgu sonucunda
  "Export all rows…" (ya da durum çubuğundaki "export all rows"). Satır sınırı olmadan, 5.000'lik sayfalar
  halinde okunup seçilen dosyaya parça parça yazılır; bellekte tüm sonuç tutulmaz. Tablolar birincil
  anahtara göre (keyset) sayfalanır; anahtarsız tablolar ve sorgular OFFSET ile okunur (uyarı verilir;
  sorgularda sabit sıra için ORDER BY ekleyin). Yalnızca tek bir SELECT dışa aktarılabilir. Biçimler: CSV,
  JSON, SQL INSERT. İptal edilirse yarım dosya silinir.
- **Tarih gösterimi:** Ayarlar → Results → Dates and times. Hazır biçimler (ISO, milisaniyeli ISO, Türkçe
  `06.05.2024`, Avrupa, ABD, uzun ay adlı, veritabanının döndürdüğü gibi) ya da "Custom…" ile ayrı tarih ve
  tarih-saat deseni (`dd.MM.yyyy HH:mm:ss`, `d MMMM yyyy EEEE`, `'metin'`, isteğe bağlı `[.SSS]` …); ayar
  ekranında canlı önizleme vardır. Saat dilimi taşıyan değerler (timestamptz, datetimeoffset) yerel saatte
  ya da UTC'de gösterilir; saat dilimsiz tarihler veritabanındaki gibi kalır. Yalnızca sonuç tabloları
  etkilenir: kopyalama, dışa aktarma ve düzenleme ham değeri kullanır, hücrenin üstüne gelince ham değer
  görünür. PostgreSQL `date` / `timestamp` ve SQL Server `date` / `datetime` / `datetime2` / `time`
  değerleri artık saat dilimine çevrilmeden okunur (önceden `date` bir önceki güne kayıyordu).
- **Sorgu sonucunu düzenleme:** SQL editöründe çalışan bir SELECT tek bir tablodan geliyorsa ve
  birincil anahtar kolonlarını içeriyorsa sonuç yerinde düzenlenir; UPDATE yazmak gerekmez. Bir hücreye
  çift tıklayınca (ya da Enter) sağda satır paneli açılır: her kolon için tipine uygun alan (boolean için
  true / false / NULL, uzun metin ve JSON için çok satırlı kutu), NULL düğmesi, değişen alanlarda "Undo".
  Panel ızgarada seçilen satırı izler. F2 hücreyi yerinde düzenler. Değişiklikler sarı işaretlenir ve
  "N unsaved rows" çubuğundan ya da panelden **Save** (Ctrl+Enter) ile tek transaction'da kaydedilir;
  kaydedilen satırlar veritabanından yeniden okunur. Ayarlardaki "Confirm data changes" açıksa (varsayılan:
  production bağlantılarında) kayıttan önce eski → yeni değerler gösterilir, SQL gösterilmez.
  Birincil anahtar, ifadeyle hesaplanan ya da yeniden adlandırılan kolonlar (`upper(x) AS y`) salt
  okunurdur. JOIN / UNION / alt sorgu sonuçları, çok ifadeli betikler, salt okunur bağlantılar,
  ClickHouse ve manual commit modunda bekleyen yazma varken düzenleme kapalıdır; panel nedenini gösterir
  (ör. "include the primary key (id) in the SELECT list"). Sorgu yeniden çalıştırılınca kaydedilmemiş
  değişiklikler bırakılır.
- **Bellek göstergesi:** durum çubuğundaki "RAM" uygulamanın anlık bellek kullanımını 2 saniyede
  bir gösterir (2 GB'ı aşınca sarıya döner); tıklayınca süreç süreç dağılım (arayüz, ana süreç, GPU,
  local service, Java köprüsü), son 2 dakikanın grafiği ve en yüksek değer açılır. Değerler
  fiziksel bellektir (Windows'ta working set); Görev Yöneticisi'nin varsayılan sütunu özel belleği
  gösterdiği için biraz daha düşük görünebilir. Tarayıcıda çalışırken yalnızca local service ve
  sekmenin JavaScript belleği ölçülür. Ayarlar → Appearance'tan kapatılır.
- **Görselleştirme:** EXPLAIN plan ağacı (maliyet çubuklarıyla), ER diyagramı (SVG dışa aktarma).
- **Tema:** koyu, açık ya da sistem.

### Veritabanı desteği

| Özellik | PostgreSQL | MySQL / MariaDB | SQLite | SQL Server | Oracle | IBM i (AS400) | ClickHouse |
|---|---|---|---|---|---|---|---|
| Satır düzenleme | ✓ | ✓ | ✓ | ✓ | ✓ | ✓¹ | — (transaction yok) |
| Sorgu iptali / zaman aşımı | ✓ | ✓ | — | ✓ | ✓ | ✓ | ✓ |
| Fonksiyon/prosedürler | ✓ | ✓ | — | ✓ | ✓ | ✓ | — |
| Yabancı anahtar / ER ilişkileri | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | — |
| EXPLAIN | ✓ | ✓ | ✓ | ✓ | ✓ | — | ✓ |
| SSL | ✓ | ✓ | — | ✓ | ✓ (TCPS) | ✓ | ✓ (HTTPS) |
| SSH tüneli | ✓ | ✓ | — | ✓ | ✓ | ✓ | ✓ |
| Varsayılan port | 5432 | 3306 | — | 1433 | 1521 | 8471 | 8123 |

¹ IBM i'de satır düzenleme commitment control kullanır; tabloların günlüklenmiş (journaled)
olması gerekir.

**Doğrulama durumu:** PostgreSQL, MySQL ve SQLite gerçek veritabanlarıyla kullanılıyor.
SQL Server, Oracle, IBM i ve ClickHouse sürücüleri birim testleriyle (ClickHouse için HTTP
protokolü taklidiyle, IBM i JDBC köprüsü için SQLite JDBC sürücüsüyle) doğrulandı; gerçek
sunucularla henüz test edilmedi.

### Sürücüler (Drivers)

Bağlantılar varsayılan olarak yerleşik sürücüleri kullanır. **Drivers** bölümünde (sol alttaki
"Drivers" düğmesi ya da File → Drivers…) her veritabanı tipi için adlandırılmış JDBC sürücüleri
tanımlanabilir; bağlantı formundaki **Driver** alanından yerleşik sürücü ya da bu tanımlardan
biri seçilir (yalnızca aynı veritabanı tipindeki sürücüler listelenir).

- **Otomatik indirme:** Önerilen resmi sürücü (ör. `org.postgresql:postgresql`) seçilen sürümle
  Maven Central'dan indirilir ve SHA-1 özeti doğrulanır. Başka bir Maven artifact'ı da girilebilir.
- **Jar ekleme:** Sürücü ve gerektirdiği kütüphanelerin `.jar` dosyaları elle eklenebilir
  (ör. üreticinin sitesinden indirilen sürücü). "Detect" sürücü sınıfını jar'lardan bulur.
- **URL şablonu:** `{host}`, `{port}`, `{database}`, `{user}` bağlantıdan doldurulur; SSL gibi
  sürücü seçenekleri şablona eklenir.
- Dosyalar veri klasöründeki `drivers/<sürücü-id>/` altında tutulur. Her sürücü Java köprüsünde
  kendi classloader'ıyla yüklenir; aynı sürücünün farklı sürümleri bir arada kullanılabilir.
- Özel sürücüyle gezgin standart JDBC metadata'sını kullanır: tablolar, kolonlar, indeksler,
  yabancı anahtarlar, ER diyagramı, sorgu ve satır düzenleme çalışır; EXPLAIN, tablo DDL'i ve
  fonksiyon/prosedür tanımları yalnızca yerleşik sürücüde vardır. IBM i'de özel sürücü yalnızca
  jt400 sürümünü değiştirir, diğer her şey aynı kalır.
- Kullanıcıda Java gerekmez: uygulama kendi Java 21 çalışma ortamını taşır (bkz. Gömülü Java).

### Şemalar ve varsayılan şema

Bağlantı ağacında, bağlantı kullanıcısının erişebildiği tüm şemalar listelenir
(kendi şeması dışında yetki verilmiş olanlar da). Sorgu sekmesinde bağlantı
seçicisinin yanındaki **şema seçicisi** ile o sekme için varsayılan şema
belirlenir; nitelenmemiş tablo adları (`SELECT * FROM musteri`) bu şemada
aranır. Seçim sekmeyle birlikte saklanır, sorgu planı (EXPLAIN) ve otomatik
tamamlama da aynı şemayı kullanır.

| Veritabanı | Uygulama |
| --- | --- |
| PostgreSQL | `search_path` = seçilen şema, `public` |
| MySQL / MariaDB | `USE şema` |
| Oracle | `ALTER SESSION SET CURRENT_SCHEMA` |
| IBM i, özel JDBC sürücüleri | JDBC `setSchema` (gerekirse `SET SCHEMA`) |
| ClickHouse | İstek veritabanı |
| SQL Server, SQLite | Oturumda varsayılan şema olmadığından, seçilen şemadaki tablo adlarının önüne şema adı eklenir |

Oturum ayarları yalnızca o sorgu için geçerlidir; bağlantı havuza dönmeden geri
alınır.

### IBM i (AS400) notları

- Bağlantı IBM'in açık kaynak **JTOpen (jt400)** JDBC sürücüsüyle yapılır. Servis, küçük bir
  Java köprüsünü (`apps/local-service/java`) başlatıp onunla konuşur.
- **Kullanıcıda Java gerekmez.** Uygulama Eclipse Temurin 21 JRE'yi kendisi taşır (bkz. Gömülü
  Java). JDK yalnızca geliştirmede, köprüyü derlemek için gerekir.
- "Default library" alanı varsayılan kütüphanedir (SQL şeması, ör. `QGPL`). Adlandırma SQL
  biçimindedir: `KUTUPHANE.TABLO`.
- Port varsayılan (8471, TLS için 9471) bırakılırsa jt400 port eşleyiciyi (449) kullanır.
- Kütüphaneler, tablolar, kolonlar, indeksler ve kısıtlar `QSYS2` kataloğundan okunur; DDL
  `QSYS2.GENERATE_SQL` ile üretilir. Sistem kütüphaneleri (`Q*`, `SYS*`; `QGPL` hariç) gizlenir.
- SQL PL blokları (`BEGIN … END`, `CREATE PROCEDURE …`) tek başına `/` içeren satırla bitirilir.
- Sorgu planı (EXPLAIN) JDBC ile alınamadığından desteklenmez; IBM i Access Client Solutions'taki
  Visual Explain kullanılabilir.

### Oracle notları

- Oracle Instant Client **gerekmez**: `oracledb` sürücüsü saf JavaScript "Thin" modunda çalışır
  (Oracle Database 12.1 ve üzeri).
- Bağlantıdaki "Service name" alanı servis adıdır (ör. Oracle Free için `FREEPDB1`).
- Şemalar Oracle kullanıcılarıdır; yalnızca sistem dışı ve nesnesi olan kullanıcılar listelenir.
- PL/SQL blokları (`BEGIN … END;`, `CREATE FUNCTION …`) SQL Developer'daki gibi tek başına `/`
  içeren satırla bitirilir; düz SQL ifadeleri `;` ile ayrılabilir.
- Editörden çalışan ifadeler otomatik commit edilir (diğer veritabanlarıyla tutarlı). Data Viewer
  değişiklikleri ise tek transaction içinde, onaydan sonra uygulanır.
- DDL `DBMS_METADATA` ile alınır; başka şemaların nesneleri için yetki yoksa kolon ve
  kısıtlardan üretilir.

## Geliştirme

```bash
pnpm install
pnpm --filter local-service build:java   # Java köprüsü (derlemek için JDK 11+, ör. JDK 21)
pnpm dev:desktop
```

`build:java` şunları yapar (internet gerekmez):

- jt400'ü `vendor/java/`'dan `apps/local-service/java/lib/`'e kopyalar (SHA-1 sabit),
- JDBC köprüsünü derler (`java/dist/`),
- bu bilgisayarın gömülü JRE'sini `vendor/jre/`'den `apps/local-service/java/jre/`'ye açar.

Böylece geliştirmede de servis, paketlenmiş uygulamadaki Java 21 ile çalışır; sistemde JRE/JDK
olması ya da `JAVA_HOME` gerekmez (JDK yalnızca derleme için). JDK yoksa IBM i ve JDBC sürücüleri
dışındaki her şey normal çalışır.

### Gömülü Java

IBM i ve Drivers bölümündeki JDBC sürücüleri Java köprüsüyle çalışır. Kullanıcının bilgisayarında
Java olmasın diye uygulama **Eclipse Temurin 21 JRE**'yi kendisi taşır:

- Arşivler projededir: `vendor/jre/` (Windows x64 ve macOS arm64). Sürüm ve SHA-256 özetleri
  `vendor/jre/jre.lock.json` ile sabitlenir; paketleme ve `build:java` arşivi doğrulayıp oradan
  açar, Adoptium'a ya da internete gitmez.
- Kilitte Linux ve Intel Mac da vardır; arşivleri projeye eklemek için
  `pnpm vendor:jre -- --platform linux-x64` (ya da `-- --all`).
- Yeni bir Java 21 güncellemesine geçmek için: `pnpm vendor:jre -- --update` (kilidi ve arşivleri
  yeniler; eski arşivleri silip değişiklikleri commit edin).

### Arayüz ikonları

İkonlar [Lucide](https://lucide.dev) setindendir (ISC lisansı) ama `lucide-react` paketi
kullanılmaz: uygulamanın kullandığı ikonların SVG verisi `apps/web/src/icons/` altında
projeye gömülüdür, npm/Nexus'tan indirilmesi gerekmez. Kullanımı aynıdır
(`import { Database } from '../icons'`). Yeni bir ikon için lucide.dev'deki SVG elemanlarını
`icon-data.ts`'e ekleyip `index.ts`'de bileşenini oluşturun.

Servis `http://127.0.0.1:4317`, arayüz `http://127.0.0.1:5173` adresinde çalışır.

Uygulama verisi (bağlantılar, sorgu geçmişi, kayıtlı sorgular) `studio.sqlite` dosyasındadır:

| Platform | Klasör |
|---|---|
| macOS | `~/Library/Application Support/TUKAKA Database Studio/` |
| Windows | `%APPDATA%\TUKAKA Database Studio\` |
| Linux | `~/.local/share/tukaka-database-studio/` |

Veritabanı ve SSH şifreleri bu dosyada değil, işletim sisteminin güvenli kasasında
(macOS Keychain, Windows Credential Manager, Secret Service) tutulur. Şema değişiklikleri
uygulama açılırken otomatik olarak uygulanır (`apps/local-service/src/database/migrations.ts`).

Testler ve kontroller:

```bash
pnpm --filter local-service build:java:test   # köprü testleri için sqlite-jdbc de indirilir
pnpm --filter local-service test
pnpm --filter local-service test:e2e
pnpm --filter local-service lint
pnpm --filter web lint
```

## Paketleme

Güncel kurulum dosyalarının hepsini tek komutla üretmek için (önce eski çıktılar silinir):

```bash
pnpm package:all
```

Bu komut web arayüzünü ve servisi derler, ardından şunları üretir:

- `TUKAKA Database Studio-<sürüm>-arm64.dmg` ve `-arm64-mac.zip` (macOS, Apple Silicon)
- `TUKAKA Database Studio-Setup-<sürüm>-x64.exe` (Windows yükleyici)
- `TUKAKA Database Studio-Portable-<sürüm>-x64.exe` (Windows, kurulumsuz tek dosya)
- `TUKAKA Database Studio-<sürüm>-x64-win.zip` (Windows, kurulumsuz klasör)

Tek platform için:

```bash
pnpm package:mac
pnpm package:win
pnpm package:desktop:dir   # yalnızca paketlenmemiş uygulama (hızlı test)
```

Çıktılar `apps/desktop/release/` klasörüne yazılır. Dosya adlarındaki sürüm, kökteki
`package.json` dosyasının `version` alanından gelir; yeni bir sürüm çıkarmadan önce onu artırın.

Betiğin ek seçenekleri: `--mac`, `--win`, `--linux`, `--x64`, `--arm64`, `--dir`,
`--skip-build`, `--clean`. Örneğin Intel Mac için:

```bash
node apps/desktop/scripts/package.mjs --mac --x64
```

Native modüller (`better-sqlite3`, keyring) her platform için hazır binary'lerle geldiğinden
Windows yükleyicisi macOS üzerinde de üretilebilir.

Paketleme Java köprüsünü derler (JDK gerekir), jt400'ü ekler ve hedef platformun Temurin 21
JRE'sini `vendor/jre/`'den (SHA-256 doğrulamalı) uygulamaya gömer; kullanıcıda Java gerekmez.
Hedefin arşivi projede yoksa kilitteki sürüm indirilip `vendor/jre/`'ye eklenir; `--offline`
ile indirme yerine hata verilir. JRE paketi yaklaşık 45 MB büyütür; `--no-jre` ile atlanabilir
(o durumda kullanıcının Java'sı gerekir).

Paketlenmiş uygulamada servis Electron içinde (`utilityProcess`) boş bir portta çalışır,
arayüz `app://tukaka` adresinden yüklenir ve her açılışta yeni bir oturum token'ı üretilir.

### Uygulama ikonu

İkonun kaynağı `apps/desktop/build-resources/icon.svg` dosyasıdır. Değiştirdikten sonra macOS'ta
PNG/ICNS/ICO dosyalarını ve web favicon'unu yeniden üretin (Chrome gerekir):

```bash
node apps/desktop/scripts/build-icons.mjs
```

### Windows'ta kurulumsuz (portable) kullanım

İki seçenek vardır; ikisi de yönetici yetkisi ya da kurulum gerektirmez:

| | Portable `.exe` | `.zip` |
|---|---|---|
| Kullanım | Çift tıklayıp çalıştırın | Bir klasöre açıp içindeki `TUKAKA Database Studio.exe`'yi çalıştırın |
| Uygulama verisi | Exe'nin yanındaki `TUKAKA Database Studio Data` klasörü (USB bellekle taşınır) | `%APPDATA%\TUKAKA Database Studio\` |
| Açılış | Her açılışta geçici klasöre açıldığı için birkaç saniye daha yavaş | Hızlı |

Notlar:

- Portable exe'yi yazma izni olan bir klasörde (masaüstü, belgeler, USB bellek) çalıştırın;
  verisi yanına yazılır.
- Bağlantı ve SSH şifreleri güvenlik gereği o bilgisayarın Windows Kimlik Bilgisi
  Yöneticisi'nde tutulur ve taşınmaz. Portable uygulamayı başka bir bilgisayarda açtığınızda
  bağlantılar listede görünür ama şifrelerin yeniden girilmesi gerekir.
- İmzasız oldukları için ilk açılışta Windows SmartScreen uyarısı çıkabilir
  ("Ek bilgi" → "Yine de çalıştır").

### Ortam değişkenleri

| Değişken | Açıklama |
|---|---|
| `TUKAKA_USER_DATA_DIR` | Masaüstü uygulamanın veri klasörü (test / taşınabilir kurulum) |
| `TUKAKA_DATA_DIR` | Servisin `studio.sqlite` klasörü |
| `TUKAKA_SESSION_TOKEN` | Servis token'ı; Electron otomatik üretir. Tanımsızsa doğrulama yalnızca geliştirmede kapalıdır |
| `TUKAKA_ALLOWED_ORIGINS` | CORS için ek origin'ler (virgülle ayrılmış) |
| `LOCAL_SERVICE_PORT` | Servis portu (`0` = boş port) |
| `TUKAKA_JAVA_HOME` | Java köprüsünün Java'sı (paketlenmiş uygulamada gömülü JRE); yoksa `<TUKAKA_JAVA_DIR>/jre`, sonra `JAVA_HOME`, `PATH` |
| `TUKAKA_JAVA_DIR` | JDBC köprüsü ve sürücü jar'larının klasörü (varsayılan: `apps/local-service/java`) |

### İmzalama

macOS paketi ad-hoc imzalıdır; başka bir Mac'te ilk açılışta Gatekeeper uyarısı verir
(sağ tık → Aç). Dağıtım için Apple Developer ID ile imzalama ve notarization,
Windows için kod imzalama sertifikası gerekir (`CSC_LINK` / `CSC_KEY_PASSWORD`).
