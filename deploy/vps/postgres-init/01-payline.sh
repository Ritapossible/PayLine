#!/bin/sh
# Runs once, on an empty data volume: Payline's database and its own role.
# The anchor and the API share this database (their tables do not overlap).
set -eu
psql -v ON_ERROR_STOP=1 --username postgres <<SQL
create role payline login password '${PAYLINE_DB_PASSWORD}';
create database payline owner payline;
SQL
