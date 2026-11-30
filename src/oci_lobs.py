"""OCI LOB snapshots backed by values from the Node session."""

from collections import OrderedDict

from seerdb.common import tns
from seerdb.common.tns_consts import TNS_LOB_OP_READ
from seerdb.server import session as wire_session

MAX_BYTES = 16 * 1024 * 1024
MAX_LOCATORS = 8192


class OciLobReads:
    def __init__(self):
        self.values = OrderedDict()
        self.bytes = 0
        self.next_id = 0
        self.request = None

    def install(self):
        tns.encode_lob_locator_oci = self.locator
        wire_session.parse_lobops_read = self.parse
        wire_session.encode_lob_read_response_oci = self.reply

    def locator(self, value, is_clob, national=False, slot=None, lob_var=None):
        if value is None:
            return tns._LOB_CELL_OCI({"locator_length": 0})
        content = value.encode("utf-16-be") if is_clob else bytes(value)
        while self.values and (len(self.values) >= MAX_LOCATORS or self.bytes + len(content) > MAX_BYTES):
            _, (expired, _) = self.values.popitem(last=False)
            self.bytes -= len(expired)
        self.next_id = (self.next_id % 0xFFFFFFFE) + 1
        locator = tns._oci_lob_locator_cell(
            is_clob, national, slot=slot, lob_var=self.next_id - 1, byte_size=len(content)
        )
        self.values[self.next_id] = (content, locator)
        self.bytes += len(content)
        return tns._LOB_CELL_OCI({
            "locator_length": len(locator),
            "has_metadata": tns._SESSION_FEATURES.get().oci_lob_12c,
            "size": len(content) // (2 if is_clob else 1),
            "chunk_size": tns._OCI_LOB_CHUNK_SIZE,
            "locator": locator,
        })

    def parse(self, body):
        self.request = tns._oci_lobops_read(body)
        return 1, 0  # This adapter serves reads by locator id.

    def reply(self, _unused, _amount, _total, **kwargs):
        request, self.request = self.request, None
        sequence = kwargs["sequence"]
        fields = request and tns._oci_lob_locator_from(request["locator"])
        entry = fields and self.values.get(fields["lob_var"])
        if not entry or request["operation"] != TNS_LOB_OP_READ:
            return tns.encode_error_oci(22275, "invalid LOB locator specified for this operation", sequence=sequence)
        self.values.move_to_end(fields["lob_var"])
        content, locator = entry
        unit = 1 if fields["lob_kind"] == 1 else 2
        offset = max(request["source_offset"] - 1, 0)
        end = min(offset + request.get("amount", len(content)), len(content) // unit)
        if unit == 2:
            def is_high(position):
                return 0 <= position < len(content) and 0xD8 <= content[position] <= 0xDB

            if is_high((offset - 1) * 2):
                return tns.encode_error_oci(22831, "offset or offset+amount does not land on character boundary",
                                            sequence=sequence)
            if is_high((end - 1) * 2):
                end -= 1
        chunk = content[offset * unit:end * unit]
        return tns._LOB_READ_REPLY_OCI({
            "lob_data": tns._oci_lob_data(chunk),
            "locator": locator,
            "amount": len(chunk) // unit,
            "status": tns._oci_lob_read_status(sequence),
        })
