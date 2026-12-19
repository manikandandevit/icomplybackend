import utils.session
import os
import psycopg
import json
import datetime
from decimal import Decimal
import uuid

DB_URL = "postgresql://postgres.ykxeqpnaggawupoiikyn:vUK8%40w%24D3%5E%5EYJxs@aws-0-ap-south-1.pooler.supabase.com:6543/postgres"
OUT_DIR = r"c:\Users\manik\StudioProjects\Icomply\db_dump"
os.makedirs(OUT_DIR, exist_ok=True)

def format_sql_value(val):
    if val is None:
        return "NULL"
    elif isinstance(val, bool):
        return "TRUE" if val else "FALSE"
    elif isinstance(val, (int, float, Decimal)):
        return str(val)
    elif isinstance(val, (dict, list)):
        json_str = json.dumps(val, default=str)
        escaped = json_str.replace("'", "''")
        return f"'{escaped}'"
    elif isinstance(val, (datetime.datetime, datetime.date, datetime.time)):
        return f"'{val.isoformat()}'"
    elif isinstance(val, uuid.UUID):
        return f"'{str(val)}'"
    elif isinstance(val, (bytes, bytearray)):
        return f"'\\x{val.hex()}'::bytea"
    else:
        s = str(val).replace("'", "''")
        return f"'{s}'"

def dump_separate():
    with psycopg.connect(DB_URL) as conn:
        with conn.cursor() as cur:
            # 1. Fetch sequences and tables
            cur.execute("SELECT sequence_name FROM information_schema.sequences WHERE sequence_schema = 'public' ORDER BY sequence_name;")
            sequences = [r[0] for r in cur.fetchall()]

            cur.execute("SELECT table_name FROM information_schema.tables WHERE table_schema = 'public' AND table_type = 'BASE TABLE' ORDER BY table_name;")
            tables = [r[0] for r in cur.fetchall()]

            # ─── FILE 1: 01_SCHEMA_ONLY.SQL ───
            schema_out = [
                "-- =============================================================================",
                "-- STEP 1: EXTENSIONS, SEQUENCES, TABLES SCHEMA & INDEXES ONLY",
                f"-- Generated: {datetime.datetime.now().isoformat()}",
                "-- =============================================================================\n",
                'CREATE EXTENSION IF NOT EXISTS "uuid-ossp";',
                'CREATE EXTENSION IF NOT EXISTS "pgcrypto";\n',
                "SET statement_timeout = 0;",
                "SET client_encoding = 'UTF8';\n",
                "-- SEQUENCES",
            ]
            for seq in sequences:
                schema_out.append(f'CREATE SEQUENCE IF NOT EXISTS public."{seq}";')
            schema_out.append("\n-- TABLES")

            for table in tables:
                cur.execute("""
                    SELECT 
                        a.attname AS column_name,
                        format_type(a.atttypid, a.atttypmod) AS data_type,
                        a.attnotnull AS not_null,
                        pg_get_expr(d.adbin, d.adrelid) AS default_value
                    FROM pg_attribute a
                    LEFT JOIN pg_attrdef d ON a.attrelid = d.adrelid AND a.attnum = d.adnum
                    JOIN pg_class c ON a.attrelid = c.oid
                    JOIN pg_namespace n ON c.relnamespace = n.oid
                    WHERE n.nspname = 'public' AND c.relname = %s AND a.attnum > 0 AND NOT a.attisdropped
                    ORDER BY a.attnum;
                """, (table,))
                cols = cur.fetchall()

                col_defs = []
                for col_name, data_type, not_null, default_val in cols:
                    line = f'    "{col_name}" {data_type}'
                    if default_val:
                        line += f' DEFAULT {default_val}'
                    if not_null:
                        line += ' NOT NULL'
                    col_defs.append(line)

                cur.execute("""
                    SELECT c.conname, pg_get_constraintdef(c.oid)
                    FROM pg_constraint c
                    JOIN pg_class t ON c.conrelid = t.oid
                    JOIN pg_namespace n ON t.relnamespace = n.oid
                    WHERE n.nspname = 'public' AND t.relname = %s AND c.contype = 'p';
                """, (table,))
                pk = cur.fetchone()
                if pk:
                    col_defs.append(f'    CONSTRAINT "{pk[0]}" {pk[1]}')

                cur.execute("""
                    SELECT c.conname, pg_get_constraintdef(c.oid)
                    FROM pg_constraint c
                    JOIN pg_class t ON c.conrelid = t.oid
                    JOIN pg_namespace n ON t.relnamespace = n.oid
                    WHERE n.nspname = 'public' AND t.relname = %s AND c.contype = 'u';
                """, (table,))
                for uname, udef in cur.fetchall():
                    col_defs.append(f'    CONSTRAINT "{uname}" {udef}')

                schema_out.append(f'DROP TABLE IF EXISTS public."{table}" CASCADE;')
                schema_out.append(f'CREATE TABLE public."{table}" (')
                schema_out.append(',\n'.join(col_defs))
                schema_out.append(');\n')

            schema_out.append("\n-- INDEXES")
            cur.execute("""
                SELECT indexdef FROM pg_indexes 
                WHERE schemaname = 'public' 
                AND indexname NOT IN (SELECT conname FROM pg_constraint WHERE contype IN ('p', 'u'))
                ORDER BY tablename, indexname;
            """)
            for idef in cur.fetchall():
                schema_out.append(f"{idef[0]};")

            schema_path = os.path.join(OUT_DIR, "01_schema_only.sql")
            with open(schema_path, "w", encoding="utf-8") as f:
                f.write("\n".join(schema_out))
            print(f"01_schema_only.sql saved: {os.path.getsize(schema_path)/1024:.1f} KB")

            # ─── FILE 2: 02_DATA_MASTER_AND_PAYROLL.SQL (All tables except heavy candidates/onboarding) ───
            data_core_out = [
                "-- =============================================================================",
                "-- STEP 2: DATA FOR CORE, EMPLOYEES, ATTENDANCE, PAYROLL & FILING",
                "-- =============================================================================\n",
                "SET session_replication_role = 'replica';\n"
            ]
            
            # ─── FILE 3: 03_DATA_CANDIDATES.SQL ───
            data_candidates_out = [
                "-- =============================================================================",
                "-- STEP 3: DATA FOR RECRUITMENT & CANDIDATES",
                "-- =============================================================================\n",
                "SET session_replication_role = 'replica';\n"
            ]

            # ─── FILE 4: 04_DATA_ONBOARDING.SQL ───
            data_onboarding_out = [
                "-- =============================================================================",
                "-- STEP 4: DATA FOR ONBOARDING",
                "-- =============================================================================\n",
                "SET session_replication_role = 'replica';\n"
            ]

            for table in tables:
                cur.execute(f'SELECT * FROM public."{table}"')
                rows = cur.fetchall()
                if not rows:
                    continue

                col_names = [desc[0] for desc in cur.description]
                cols_str = ', '.join([f'"{c}"' for c in col_names])

                target_list = data_core_out
                chunk_size = 20
                if table == "ca_candidates":
                    target_list = data_candidates_out
                    chunk_size = 2
                elif table == "ca_onboarding":
                    target_list = data_onboarding_out
                    chunk_size = 2

                target_list.append(f'-- Data for public."{table}" ({len(rows)} rows)')
                for i in range(0, len(rows), chunk_size):
                    chunk = rows[i:i+chunk_size]
                    values_list = []
                    for row in chunk:
                        vals_formatted = [format_sql_value(v) for v in row]
                        values_list.append(f"  ({', '.join(vals_formatted)})")
                    target_list.append(f'INSERT INTO public."{table}" ({cols_str}) VALUES\n' + ',\n'.join(values_list) + ';')
                target_list.append("")

            data_core_out.append("SET session_replication_role = 'origin';\n")
            data_candidates_out.append("SET session_replication_role = 'origin';\n")
            data_onboarding_out.append("SET session_replication_role = 'origin';\n")

            p2 = os.path.join(OUT_DIR, "02_data_master_and_payroll.sql")
            with open(p2, "w", encoding="utf-8") as f:
                f.write("\n".join(data_core_out))
            print(f"02_data_master_and_payroll.sql saved: {os.path.getsize(p2)/1024:.1f} KB")

            p3 = os.path.join(OUT_DIR, "03_data_candidates.sql")
            with open(p3, "w", encoding="utf-8") as f:
                f.write("\n".join(data_candidates_out))
            print(f"03_data_candidates.sql saved: {os.path.getsize(p3)/1024:.1f} KB")

            p4 = os.path.join(OUT_DIR, "04_data_onboarding.sql")
            with open(p4, "w", encoding="utf-8") as f:
                f.write("\n".join(data_onboarding_out))
            print(f"04_data_onboarding.sql saved: {os.path.getsize(p4)/1024:.1f} KB")

            # ─── FILE 5: 05_FOREIGN_KEYS_AND_SEQUENCES.SQL ───
            fks_out = [
                "-- =============================================================================",
                "-- STEP 5: FOREIGN KEY CONSTRAINTS & SEQUENCE AUTO-INCREMENT SETVAL",
                "-- =============================================================================\n"
            ]
            for table in tables:
                cur.execute("""
                    SELECT c.conname, pg_get_constraintdef(c.oid)
                    FROM pg_constraint c
                    JOIN pg_class t ON c.conrelid = t.oid
                    JOIN pg_namespace n ON t.relnamespace = n.oid
                    WHERE n.nspname = 'public' AND t.relname = %s AND c.contype = 'f';
                """, (table,))
                for fkname, fkdef in cur.fetchall():
                    fks_out.append(f'ALTER TABLE ONLY public."{table}" ADD CONSTRAINT "{fkname}" {fkdef};')
            fks_out.append("\n-- SEQUENCE SETVAL")
            for seq in sequences:
                try:
                    cur.execute(f'SELECT last_value, is_called FROM public."{seq}"')
                    last_val, is_called = cur.fetchone()
                    fks_out.append(f"SELECT setval('public.\"{seq}\"', {last_val}, {str(is_called).lower()});")
                except:
                    pass

            fks_out.append("\nSET session_replication_role = 'origin';\n")
            p5 = os.path.join(OUT_DIR, "05_foreign_keys_and_sequences.sql")
            with open(p5, "w", encoding="utf-8") as f:
                f.write("\n".join(fks_out))
            print(f"05_foreign_keys_and_sequences.sql saved: {os.path.getsize(p5)/1024:.1f} KB")

if __name__ == "__main__":
    dump_separate()
